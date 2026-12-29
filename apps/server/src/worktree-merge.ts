import { createHash } from "node:crypto";
import type { WorktreeStatus } from "@superhive/protocol";
import { readableName, unquoteName } from "./git-names.js";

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
type Touched = { hash: string; paths: string[] };

/** 最多看多少个提交。只比目录树、不读文件内容，几千个也就零点几秒，还按提交号缓存 */
const HISTORY_LIMIT = 5_000;
const BATCH = 100;
/** 合并提交和被合进来的那边比，一次就可能列出上千个文件，每批少放几个 */
const MERGE_BATCH = 25;
/** 按提交号缓存的指纹最多几条：提交的内容不会变，每条不到 200 字节 */
const CACHE_LIMIT = 20_000;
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

type Entrance = { merge: Revision; parent: string };

/**
 * 一段提交历史（父提交在前）。回答两件事：谁是谁的祖先；一个提交是经过哪几次合并进到 head 的。
 * rev-list 排出来的先后不等于继承关系，并行分支上的提交也会排成一前一后。
 */
class CommitGraph {
  private readonly index = new Map<string, number>();
  private readonly entrances: Entrance[][] = [];
  private readonly words: number;
  private ancestors: Uint32Array | undefined;

  constructor(
    private readonly revisions: Revision[],
    head: string,
  ) {
    revisions.forEach(({ hash }, position) => this.index.set(hash, position));
    this.words = Math.ceil(revisions.length / 32);
    this.walk(head, []);
  }

  /** 沿第一个父提交走成一条线。线上的合并由旧到新，各自带进来的提交再分别走；先进来的先算 */
  private walk(head: string, entrances: Entrance[]): void {
    const line: Revision[] = [];
    let position = this.index.get(head);
    while (position !== undefined && !this.entrances[position]) {
      this.entrances[position] = entrances;
      const revision = this.revisions[position]!;
      line.push(revision);
      position = this.index.get(revision.parents[0] ?? "");
    }
    for (const merge of line.reverse())
      for (const parent of merge.parents.slice(1)) {
        const from = this.index.get(parent);
        if (from !== undefined && !this.entrances[from])
          this.walk(parent, [...entrances, { merge, parent }]);
      }
  }

  /** 这个提交经过的合并，和每次是从哪一边进来的。本来就在 head 那条线上的为空；没算到的为 undefined */
  into(hash: string): Entrance[] | undefined {
    return this.entrances[this.index.get(hash) ?? -1];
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

/**
 * 判断一条分支的改动是不是已经在目标分支上。判成已合入的会被自动删掉，所以只认能证明的：
 * - 是目标分支的祖先；
 * - 每个提交在目标分支上都有一个对应的提交，改的文件、改前和改后的内容逐字节相同；
 *   改同一个文件的几个提交，对应的提交之间也要真有先后继承关系；
 * - 整条分支的改动等于目标分支上的一个提交，同样逐字节相同。
 * 后两种，对应的提交如果是从别的分支合进来的，每次合并都得留下了那几处改动。
 *
 * 不用 patch-id：它忽略空白和行号，"A B" 和 "AB"、两个长得一样的函数里各改一处，算出来都一样。
 * 代价是目标分支先改过同一个文件的认不出来，那种交给房主看过再丢弃。
 */
export class MergeHistory {
  private readonly keys = new Map<string, string>();
  /** 正在算的：同时检查的几条任务线不重复算同一个提交 */
  private readonly inflight = new Map<string, Promise<string>>();
  /** 合并提交里人手工改过的文件，按提交号缓存 */
  private readonly manual = new Map<string, ReadonlySet<string>>();

  constructor(
    private readonly git: RunGit,
    private readonly tryGit: TryGit,
  ) {}

  async check(repository: Repository, tip: string, target: string): Promise<MergeCheck> {
    const { repo } = repository;
    const bases = (await this.git(repo, ["merge-base", "--all", tip, target])).trim().split("\n");
    if (bases.includes(tip)) return { merged: true, mergeMethod: "ancestor" };
    const own = await this.revisions(repo, tip, target);
    const history = await this.revisions(repo, target, tip);
    if (!own.length || !history.length || own.length > HISTORY_LIMIT) return { merged: false };
    const changes = await this.changes(repo, own);
    const graph = new CommitGraph(history, target);
    const keys = await this.targetKeys(repository, history);

    const plain = own.filter((item) => item.parents.length < 2);
    if (
      plain.some((item) => changes.get(item.hash)?.length) &&
      !(await this.unmatched(repository, plain, changes, graph, history, keys)).length &&
      // 合并提交的内容来自两边。自己还带着改动的（解过冲突、顺手改过），目标分支上不一定有
      (plain.length === own.length || (await this.onlyMerges(repository, tip, own, plain, changes)))
    )
      return { merged: true, mergeMethod: "patches" };

    // 交叉合并过的分支有好几个分叉点，说不清「整条分支的改动」是相对哪一个
    if (bases.length !== 1) return { merged: false };
    const net =
      parseChanges(await this.git(repo, [...EXACT_DIFF, bases[0]!, tip], undefined, "latin1")).get(
        "",
      ) ?? [];
    const key = changeKey(net);
    if (!key) return { merged: false };
    // 某个文件改成最终的样子后又改走、再改回来：对上的可能只是第一次，目标分支后来撤掉了也看不出来
    const final = new Map(net.map((change) => [change.path, change.after]));
    if (
      own.some((item) =>
        changes.get(item.hash)?.some((change) => final.get(change.path) === change.before),
      )
    )
      return { merged: false };
    const paths = [...final.keys()];
    const same = history.flatMap(({ hash }) => (keys.get(hash) === key ? [{ hash, paths }] : []));
    return (await this.kept(repository, graph, same)).size
      ? { merged: true, mergeMethod: "squash" }
      : { merged: false };
  }

  /**
   * 分支上有哪些普通提交在目标分支上找不到一模一样的，以及它们改了哪些文件。空提交不算。
   * 提交太多、或者有写不出来的文件名时返回 undefined：核对不全，不能说剩下的都有
   */
  async missing(
    repository: Repository,
    tip: string,
    target: string,
  ): Promise<Map<string, string[]> | undefined> {
    const { repo } = repository;
    const own = await this.revisions(repo, tip, target);
    if (own.length > HISTORY_LIMIT) return undefined;
    const history = await this.revisions(repo, target, tip);
    const changes = await this.changes(repo, own);
    const graph = new CommitGraph(history, target);
    const keys = await this.targetKeys(repository, history);
    const plain = own.filter((item) => item.parents.length < 2);
    const missing = await this.unmatched(repository, plain, changes, graph, history, keys);
    return readable(
      missing.map((hash) => [hash, changes.get(hash)!.map((change) => change.path)] as const),
    );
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

  /** 分支自己的合并提交没带改动，也没把合进来的提交丢掉 */
  private async onlyMerges(
    repository: Repository,
    tip: string,
    own: Revision[],
    plain: Revision[],
    changes: ReadonlyMap<string, Change[]>,
  ): Promise<boolean> {
    const edits = await this.manualEdits(
      repository,
      own.filter(({ parents }) => parents.length > 1),
    );
    if (!edits || [...edits.values()].some((paths) => paths.size > 0)) return false;
    const touched = plain.flatMap(({ hash }) => {
      const paths = (changes.get(hash) ?? []).map((change) => change.path);
      return paths.length ? [{ hash, paths }] : [];
    });
    return (
      (await this.kept(repository, new CommitGraph(own, tip), touched)).size === touched.length
    );
  }

  /**
   * 合并提交自己带的改动：重新自动合一遍，和提交里的不一样的文件就是。解过冲突、合并时顺手改过的都算；
   * 没有就是空的，它的内容全在别的提交里。旧版 Git 不认这个参数时返回 undefined。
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
    for (let start = 0; start < pairs.length; start += MERGE_BATCH) {
      const batch = pairs.slice(start, start + MERGE_BATCH);
      const { code, stdout } = await this.tryGit(
        repo,
        [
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

  /**
   * 哪些提交的改动真的进了 head。从别的分支合进来的，沿途每次合并都要对这几个文件核对：
   * 合并结果和进来的这一边一样，就是留下了；不一样时，得是两边都改过、自动合出来的，不能是人挑了另一边。
   */
  private async kept(
    repository: Repository,
    graph: CommitGraph,
    commits: Touched[],
  ): Promise<Set<string>> {
    const { repo } = repository;
    const jobs = new Map<string, Entrance & { paths: Set<string> }>();
    const keyOf = ({ merge, parent }: Entrance) => `${merge.hash}\0${parent}`;
    const known = commits.filter(({ hash }) => graph.into(hash));
    for (const { hash, paths } of known)
      for (const entrance of graph.into(hash)!) {
        const job = jobs.get(keyOf(entrance)) ?? { ...entrance, paths: new Set<string>() };
        for (const path of paths) job.paths.add(path);
        jobs.set(keyOf(entrance), job);
      }
    const differs = new Map<string, Set<string>>();
    const fromSide = await this.against(repo, [...jobs.values()]);
    for (const [key, job] of jobs) {
      const changed = [...job.paths].filter((path) => fromSide.get(key)!.has(path));
      if (changed.length) differs.set(key, new Set(changed));
    }
    const unclear = [...differs.keys()].map((key) => jobs.get(key)!.merge);
    const merges = [...new Map(unclear.map((merge) => [merge.hash, merge])).values()];
    const fromMain = await this.changes(repo, merges);
    const edits = await this.manualEdits(repository, merges);
    for (const [key, paths] of differs) {
      const { hash } = jobs.get(key)!.merge;
      const main = new Set(fromMain.get(hash)?.map((change) => change.path));
      for (const path of paths)
        if (edits && main.has(path) && !edits.get(hash)!.has(path)) paths.delete(path);
    }
    return new Set(
      known
        .filter(({ hash, paths }) =>
          graph.into(hash)!.every((entrance) => {
            const dropped = differs.get(keyOf(entrance));
            return !dropped || !paths.some((path) => dropped.has(path));
          }),
        )
        .map(({ hash }) => hash),
    );
  }

  /** 合并结果和进来的那一边相比，哪些文件不一样 */
  private async against(repo: string, jobs: Entrance[]): Promise<Map<string, Set<string>>> {
    const result = new Map<string, Set<string>>();
    let rest = jobs;
    while (rest.length) {
      // 输出只写合并提交的号，同一个合并的几个来源分开问
      const batch = new Map<string, Entrance>();
      for (const job of rest) {
        if (batch.size === MERGE_BATCH) break;
        if (!batch.has(job.merge.hash)) batch.set(job.merge.hash, job);
      }
      const taken = new Set(batch.values());
      const changes = await this.changes(
        repo,
        [...taken].map(({ merge, parent }) => ({ hash: merge.hash, parents: [parent] })),
      );
      for (const { merge, parent } of taken)
        result.set(
          `${merge.hash}\0${parent}`,
          new Set(changes.get(merge.hash)!.map((change) => change.path)),
        );
      rest = rest.filter((job) => !taken.has(job));
    }
    return result;
  }

  /**
   * 一个对一个地找，对应的提交得真进了目标分支。同一个文件的几次改动，后一个还得是前一个的后代：
   * 分支「改、撤销、再改」，目标分支只有「改、撤销」、别的分支上另有一次「改」时，第三个找不到对应的。
   */
  private async unmatched(
    repository: Repository,
    own: Revision[],
    changes: ReadonlyMap<string, Change[]>,
    graph: CommitGraph,
    history: Revision[],
    keys: ReadonlyMap<string, string>,
  ): Promise<string[]> {
    const wanted = own.flatMap(({ hash }) => {
      const list = changes.get(hash) ?? [];
      return list.length
        ? [{ hash, key: changeKey(list), paths: list.map((change) => change.path) }]
        : [];
    });
    const pathsOf = new Map(wanted.map(({ key, paths }) => [key, paths]));
    const same = history.flatMap(({ hash }) => {
      const paths = pathsOf.get(keys.get(hash) ?? "");
      return paths ? [{ hash, paths }] : [];
    });
    const kept = await this.kept(repository, graph, same);
    const available = new Map<string, string[]>();
    for (const { hash } of same) {
      if (!kept.has(hash)) continue;
      const key = keys.get(hash)!;
      const list = available.get(key);
      if (list) list.push(hash);
      else available.set(key, [hash]);
    }
    const latest = new Map<string, string>();
    const missing: string[] = [];
    for (const { hash, key, paths } of wanted) {
      const before = new Set(paths.flatMap((path) => latest.get(path) ?? []));
      const candidates = available.get(key) ?? [];
      const found = candidates.findIndex((candidate) =>
        [...before].every((earlier) => graph.isAncestor(earlier, candidate)),
      );
      if (found < 0) {
        missing.push(hash);
        continue;
      }
      const [match] = candidates.splice(found, 1);
      for (const path of paths) latest.set(path, match!);
    }
    return missing;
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

  /** 目标分支上各提交的指纹。目标分支前进以后只算新增的；别的检查正在算的就等它的结果 */
  private async targetKeys(
    { repo, commonDir }: Repository,
    revisions: Revision[],
  ): Promise<Map<string, string>> {
    const id = (hash: string) => `${commonDir}\0${hash}`;
    const result = new Map<string, string>();
    const waiting: Array<[string, Promise<string>]> = [];
    const missing: Revision[] = [];
    for (const revision of revisions) {
      const known = this.recall(id(revision.hash));
      const pending = this.inflight.get(id(revision.hash));
      if (known !== undefined) result.set(revision.hash, known);
      else if (pending) waiting.push([revision.hash, pending]);
      else missing.push(revision);
    }
    let previous: Promise<unknown> = Promise.resolve();
    for (let start = 0; start < missing.length; start += BATCH) {
      const batch = missing.slice(start, start + BATCH);
      const job = previous.then(async () => {
        const changes = await this.changes(repo, batch);
        return new Map(batch.map(({ hash }) => [hash, changeKey(changes.get(hash) ?? [])]));
      });
      previous = job;
      for (const { hash } of batch) {
        const pending = job.then((computed) => {
          const key = computed.get(hash)!;
          this.remember(id(hash), key);
          return key;
        });
        this.inflight.set(id(hash), pending);
        void pending
          .finally(() => {
            if (this.inflight.get(id(hash)) === pending) this.inflight.delete(id(hash));
          })
          .catch(() => undefined);
        waiting.push([hash, pending]);
      }
    }
    for (const [hash, pending] of waiting) result.set(hash, await pending);
    return result;
  }

  /** 有就挪到最后，淘汰时先丢最久没用过的 */
  private recall(id: string): string | undefined {
    const value = this.keys.get(id);
    if (value === undefined) return undefined;
    this.keys.delete(id);
    this.keys.set(id, value);
    return value;
  }

  private remember(id: string, key: string): void {
    this.keys.delete(id);
    if (this.keys.size >= CACHE_LIMIT) this.keys.delete(this.keys.keys().next().value!);
    this.keys.set(id, key);
  }
}
