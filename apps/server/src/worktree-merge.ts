import { createHash } from "node:crypto";
import type { WorktreeStatus } from "@superhive/protocol";

type TryGit = typeof import("./worktrees.js").worktreeGit;
type RunGit = (cwd: string, args: string[], input?: string) => Promise<string>;
type Repository = { repo: string; commonDir: string };

export type MergeCheck = { merged: boolean; mergeMethod?: WorktreeStatus["mergeMethod"] };

type Revision = { hash: string; parents: string[] };
/** 一个文件改前、改后的「模式 + 对象号」。对象号由内容算出，相同就是逐字节相同；没有这个文件时全是 0 */
type Change = { path: string; before: string; after: string };

/** 最多看多少个提交。只比目录树、不读文件内容，几千个也就零点几秒，还按提交号缓存 */
const HISTORY_LIMIT = 5_000;
const BATCH = 100;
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
  for (const { path, before, after } of changes) hash.update(`${before}\0${after}\0${path}\0`);
  return hash.digest("hex");
}

/** 解析 `git log --format=%x01%H --name-only`：每个提交列了哪些文件 */
function filesByCommit(output: string): Map<string, string[]> {
  const names = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of output.split("\n")) {
    // 文件名里的控制字符会被 git 转义，所以 \x01 开头的行一定是提交行
    if (line.startsWith("\x01")) names.set(line.slice(1), (current = []));
    else if (line && current) current.push(line);
  }
  return names;
}

/**
 * 判断一条分支的改动是不是已经在目标分支上。判成已合入的会被自动删掉，所以只认能证明的：
 * - 是目标分支的祖先；
 * - 每个提交在目标分支上都有一个对应的提交，改的文件、改前和改后的内容逐字节相同，先后也对得上；
 * - 整条分支的改动等于目标分支上的一个提交，同样逐字节相同。
 *
 * 不用 patch-id：它忽略空白和行号，"A B" 和 "AB"、两个长得一样的函数里各改一处，算出来都一样。
 * 代价是目标分支先改过同一个文件的认不出来，那种交给房主看过再丢弃。
 */
export class MergeHistory {
  private readonly keys = new Map<string, string>();
  /** 正在算的：同时检查的几条任务线不重复算同一个提交 */
  private readonly inflight = new Map<string, Promise<string>>();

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
    const keys = await this.targetKeys(repository, history);

    const plain = own.filter((item) => item.parents.length < 2);
    if (
      plain.some((item) => changes.get(item.hash)?.length) &&
      !this.unmatched(plain, changes, history, keys).length &&
      // 合并提交的内容来自两边。自己还带着改动的（解过冲突、顺手改过），目标分支上不一定有
      (plain.length === own.length ||
        (await this.mergeEdits(repo, [tip, `^${target}`]))?.size === 0)
    )
      return { merged: true, mergeMethod: "patches" };

    // 交叉合并过的分支有好几个分叉点，说不清「整条分支的改动」是相对哪一个
    if (bases.length !== 1) return { merged: false };
    const net = parseChanges(await this.git(repo, [...EXACT_DIFF, bases[0]!, tip])).get("") ?? [];
    const key = changeKey(net);
    if (!key || !history.some((item) => keys.get(item.hash) === key)) return { merged: false };
    // 某个文件改成最终的样子后又改走、再改回来：对上的可能只是第一次，目标分支后来撤掉了也看不出来
    const final = new Map(net.map((change) => [change.path, change.after]));
    const revisited = own.some((item) =>
      changes.get(item.hash)?.some((change) => final.get(change.path) === change.before),
    );
    return revisited ? { merged: false } : { merged: true, mergeMethod: "squash" };
  }

  /** 分支上有哪些普通提交在目标分支上找不到一模一样的，以及它们改了哪些文件。空提交不算 */
  async missing(
    repository: Repository,
    tip: string,
    target: string,
  ): Promise<Map<string, string[]>> {
    const { repo } = repository;
    const own = await this.revisions(repo, tip, target);
    const history = await this.revisions(repo, target, tip);
    const changes = await this.changes(repo, own);
    const keys = await this.targetKeys(repository, history);
    const plain = own.filter((item) => item.parents.length < 2);
    return new Map(
      this.unmatched(plain, changes, history, keys).map((hash) => [
        hash,
        changes.get(hash)!.map((change) => change.path),
      ]),
    );
  }

  /**
   * 合并提交自己带的改动（按提交列出文件）：重新自动合一遍，和提交里的不一样的地方就是。解过冲突、合并时顺手改过的都算；
   * 一样的不列，它的内容全在别的提交里。旧版 Git 不认这个参数时返回 undefined。
   */
  async mergeEdits(repo: string, range: string[]): Promise<Map<string, string[]> | undefined> {
    const { code, stdout } = await this.tryGit(repo, [
      "-c",
      "core.quotePath=false",
      "log",
      "--merges",
      "--remerge-diff",
      "--no-renames",
      "--ignore-submodules=none",
      "--format=%x01%H",
      "--name-only",
      "--no-show-signature",
      "--no-ext-diff",
      ...range,
      "--",
    ]);
    if (code !== 0) return undefined;
    return new Map([...filesByCommit(stdout)].filter(([, files]) => files.length > 0));
  }

  /**
   * 按先后一个对一个地找。同一个文件的几次改动，在目标分支上的顺序也要一样：
   * 分支「改、撤销、再改」，目标分支只有「改、撤销」时，第三个找不到对应的。
   */
  private unmatched(
    own: Revision[],
    changes: ReadonlyMap<string, Change[]>,
    history: Revision[],
    keys: ReadonlyMap<string, string>,
  ): string[] {
    const positions = new Map<string, number[]>();
    history.forEach(({ hash }, index) => {
      const key = keys.get(hash);
      if (!key) return;
      const list = positions.get(key);
      if (list) list.push(index);
      else positions.set(key, [index]);
    });
    const latest = new Map<string, number>();
    const missing: string[] = [];
    for (const { hash } of own) {
      const list = changes.get(hash) ?? [];
      if (!list.length) continue;
      const after = Math.max(-1, ...list.map(({ path }) => latest.get(path) ?? -1));
      const candidates = positions.get(changeKey(list));
      const found = candidates?.findIndex((position) => position > after) ?? -1;
      if (!candidates || found < 0) {
        missing.push(hash);
        continue;
      }
      const [position] = candidates.splice(found, 1);
      for (const { path } of list) latest.set(path, position!);
    }
    return missing;
  }

  /** from 上有、without 上没有的提交，父提交在前。多取一个，让调用方看得出超没超上限 */
  private async revisions(repo: string, from: string, without: string): Promise<Revision[]> {
    const output = await this.git(repo, [
      "rev-list",
      "--topo-order",
      "--parents",
      `--max-count=${HISTORY_LIMIT + 1}`,
      from,
      `^${without}`,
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
