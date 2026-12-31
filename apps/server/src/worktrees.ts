import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats, Dirent } from "node:fs";
import { userFs, userFsPromises } from "./user-fs.js";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  managedWorktreeSchema,
  createWorktreeRequestSchema,
  worktreeDependenciesSchema,
  serverText,
  zhText,
  type CreateWorktreeRequest,
  type ManagedWorktree,
  type ManualWorktree,
  type ManualWorktreeContext,
  type ManualWorktreeList,
  type ManualWorktreeListRequest,
  type ManualWorktreePreview,
  type Participant,
  type ServerText,
  type ServerTextKey,
  type WorktreeDependencies,
  type WorktreeDiscardPreview,
  type WorktreeLeftovers,
  type WorktreeLeftoversPreview,
  type WorktreeStatus,
  type WorktreeUnmatched,
} from "@superhive/protocol";
import { HiveDatabase, HiveError } from "./database.js";
import { gitPath, realGitPath } from "./git-branch.js";
import { branchName, foldName } from "./git-names.js";
import { gitOperationName, slowOps } from "./slow-ops.js";
import { unmatchedOnTarget } from "./worktree-content.js";
import { hiddenChanges, withIndexSnapshot } from "./worktree-hidden.js";
import {
  append,
  assertInPlace,
  assertRemaining,
  identify,
  ignoredBlockers,
  NOTHING_REVIEWED,
  nestedRepositories,
  preciousDependencies,
  type PlainFiles,
  removeIgnored,
  scanLeftovers,
  surveyDirectories,
  UnexpectedFile,
  type Checkout as PinnedCheckout,
  type Directories,
  type RemainingVersions,
  type ReviewedFiles,
} from "./worktree-leftovers.js";
import { MergeHistory, shallowUsesBranch, type MergeCheck } from "./worktree-merge.js";
import { pinRegistration } from "./worktree-registration.js";
import { checkoutConfig, readGitPointer } from "./worktree-manual-config.js";
import { manualRefStore, type ManualRefStore } from "./worktree-manual-refs.js";
import { aliased, removalBranchState } from "./worktree-refs.js";
import {
  dependencyPlan,
  planCommand,
  prepareDependencies,
  type DependencyOutcome,
} from "./worktree-deps.js";

export { blockingIgnored, SCREENSHOT_DIRECTORY, screenshotArtifact } from "./worktree-leftovers.js";

const { lstat, mkdir, readdir, readFile, realpath } = userFsPromises;

type GitResult = { code: number; stdout: string; stderr: string };
/** latin1：每个字节原样对应一个字符。文件名要精确比对时用，按 UTF-8 解会把解不出来的字节都变成同一个 */
type GitEncoding = "utf8" | "latin1";

/** 自动批次还没动手删除就遇到占用或读取失败，留在原批次等下一次扫描。message 为空表示只是被占用。 */
class CleanupDeferred extends Error {}
/** 说不清是临时故障还是真的坏了，先留在原批次重查。 */
class CleanupUncertain extends Error {}
/** 同批其他项最多为没处理成的目录等几轮。到了就先报出去，不能让整批一直等下去。 */
const HELD_SCANS = 3;

/**
 * 任务目录和登记的对不上。switched：同一个 checkout，只是被人切到了另一条（有名字的）分支，
 * 这种情况房主可以就地修好（切回或按当前分支重新登记）。
 */
export class WorktreeIdentityError extends HiveError {
  constructor(
    text: ServerText,
    readonly switched?: { registered: string; current: string },
  ) {
    super("WORKTREE_IDENTITY", text);
  }
}

/** 仅供后台批次区分已被替换的目录与暂时无法核对的工作树，不通过接口传递。 */
class ReplacedCheckout extends WorktreeIdentityError {}
class CheckoutUnavailable extends WorktreeIdentityError {}
/** 受保护的分支或工作区入口：不清理，也不用重试 */
class ProtectedCheckout extends HiveError {}
/** 没锁住目标分支：正被别的 Git 占用，或已经移动。还没有删除任何东西。 */
class TargetUnavailable extends HiveError {}
const cleanupIssue = Symbol("cleanupIssue");
const checkoutGitDir = Symbol("checkoutGitDir");
type InspectedStatus = WorktreeStatus & {
  [cleanupIssue]?: "replaced" | "retry" | "uncertain";
  [checkoutGitDir]?: string;
};

/** 没沿用「上次用的任务目录」的原因，交给 Bridge 写进这次开工的提示和任务卡片 */
export type FocusDropped = {
  focusDropped: { worktreeId: string; path: string; branch: string; reason: string };
};
type Checkout = {
  path: string;
  /** Git 实际操作的登记路径。即使解析后指向同一目录，也不能丢掉末级软链。 */
  listed: string;
  branch: string | undefined;
  head: string | undefined;
  locked: boolean;
};
type ManualCheckout = Checkout & {
  gitDir: string | undefined;
  backId: string | undefined;
  otherHive?: true;
};

/** 任务目录里进行到一半的 git 操作：变基、git am、二分查找 */
type GitOperation = NonNullable<WorktreeStatus["operation"]>;

const OPERATION_TEXT = {
  rebase: "error.worktree.rebaseInProgress",
  am: "error.worktree.amInProgress",
  bisect: "error.worktree.bisectInProgress",
} as const satisfies Record<GitOperation, ServerTextKey>;

/** 正在变基、二分的任务目录不能清理或丢弃：说清楚是哪一种、怎么收尾 */
function operationInProgress(directory: string, operation: GitOperation): HiveError {
  return new HiveError(
    "WORKTREE_UNSAFE",
    serverText(OPERATION_TEXT[operation], { path: directory }),
  );
}

/**
 * 看 gitdir 里有没有进行到一半的变基、git am、二分查找，以及它属于哪条分支。只读这几个文件，不跑 git：
 * - rebase-merge/、rebase-apply/ 的 head-name 是开始变基时所在的分支（refs/heads/…），开始时就是
 *   detached 的写「detached HEAD」；
 * - git am 也用 rebase-apply/（里面有 applying），不分离 HEAD，也不写 head-name；
 * - BISECT_START 是开始二分时所在的分支名，开始时就是 detached 的写提交号。
 * 读不出来（不是「没有这个文件」）时按有操作算：认不出分支照旧报 detached，清理也照旧拒绝
 */
async function gitOperation(
  gitDir: string,
): Promise<{ kind: GitOperation; branch?: string | undefined } | undefined> {
  const present = (name: string) =>
    lstat(path.join(gitDir, name)).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ENOTDIR",
    );
  const read = (name: string) =>
    readFile(path.join(gitDir, name), "utf8").then(
      (text) => text.trim(),
      () => undefined,
    );
  if (await present("rebase-merge"))
    return { kind: "rebase", branch: branchName(await read("rebase-merge/head-name")) };
  if (await present("rebase-apply")) {
    if (await present("rebase-apply/applying")) return { kind: "am" };
    return { kind: "rebase", branch: branchName(await read("rebase-apply/head-name")) };
  }
  if (await present("BISECT_START")) return { kind: "bisect", branch: await read("BISECT_START") };
  return undefined;
}

/** 列一次任务线时整个仓库只读一遍的东西：仓库元数据、所有 checkout、所有分支的提交 */
type RepositorySnapshot = {
  repository: Repository;
  access: CheckoutAccess;
  checkouts: Checkout[];
  tips: Map<string, string>;
  protected: ReadonlySet<string>;
  background?: true;
};
type Repository = { repo: string; commonDir: string; target: string };
type CheckoutAccess = Awaited<ReturnType<typeof readCheckoutAccess>>;
/** 房主从房间打开的手工目录清单还要认原房间。只供仓库内部直接调用时可只给工作区路径。 */
type ManualRoom = { roomId: string; roomCreatedAt: string; workspace: string };
type ManualOrigin = {
  revision: string | undefined;
  checkout: ReturnType<typeof manualWorkspace>;
  context: ManualWorktreeContext;
  panel: Awaited<ReturnType<typeof manualPanelCheckout>>;
};

function manualContextChanged() {
  return new HiveError(
    "WORKTREE_CONTEXT_CHANGED",
    serverText("error.worktree.manualContextChanged"),
  );
}

/** 目录的时间戳会随清理变化，只认真实路径和目录本身。缺少文件号时无法区分同路径重建。 */
function manualFolder(directory: string) {
  const real = userFs.realpathSync.native(directory);
  const stat = userFs.lstatSync(real, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw new Error("Cannot identify worktree directory");
  return { real, id: `${stat.dev}/${stat.ino}/${stat.birthtimeNs}` };
}

/** 相对指向加上绝对前缀后，拼接结果可能完全相同。确认要认拼接前的原文及文件本身。 */
function pointerVersion(entry: BigIntStats, source: string, prefix: string) {
  const linked = entry.isSymbolicLink();
  const stat = linked ? userFs.lstatSync(source, { bigint: true, throwIfNoEntry: false }) : entry;
  if (!stat?.isFile()) return;
  if (!stat.ino) throw new Error("Cannot identify worktree link");
  const text = readGitPointer(source, stat.size);
  const target = text.slice(prefix.length);
  if (!text.startsWith(prefix) || !target) return;
  return {
    target,
    id:
      `${stat.dev}/${stat.ino}/${stat.birthtimeNs}/${stat.ctimeNs}` +
      (linked ? `/${entry.dev}/${entry.ino}/${entry.ctimeNs}/${source}` : ""),
  };
}

function readManualLink(file: string, prefix = "") {
  const entry = userFs.lstatSync(file, { bigint: true });
  // 工作树的 .git 必须是普通文件。私有登记里的两个指针可以是软链，
  // 但要同时绑定链接和实际文件，内容中的相对路径仍以登记目录为基准。
  if (prefix && !entry.isFile()) throw new Error("Invalid worktree link");
  const source = entry.isSymbolicLink() ? userFs.realpathSync.native(file) : file;
  const pointer = pointerVersion(entry, source, prefix);
  if (!pointer) throw new Error("Invalid worktree link");
  return { ...pointer, real: realGitPath(path.dirname(file), pointer.target) };
}

/** Git repair 可以原地改写指向。正向、反向都核对实际指向，兼容相对路径。 */
function manualLink(file: string, destination: string, prefix = "") {
  const link = readManualLink(file, prefix);
  if (link.real !== destination) throw new Error("Worktree link mismatch");
  return link;
}

/** 删掉工作树后，还能独立核对的是主工作区和共享 Git 目录。 */
function manualRepository({ repo, commonDir }: Repository) {
  const main = manualFolder(repo);
  const common = manualFolder(commonDir);
  // 即便 .git 本身没换，新增 commondir 也会把下一次 git -C repo 的写操作转到另一仓库。
  const dotGit = path.join(repo, ".git");
  if (
    main.real !== repo ||
    common.real !== commonDir ||
    userFs.lstatSync(path.join(commonDir, "commondir"), { throwIfNoEntry: false }) ||
    (repo === commonDir && userFs.lstatSync(dotGit, { throwIfNoEntry: false }))
  )
    throw new Error("Repository moved");
  if (repo !== commonDir && userFs.realpathSync.native(dotGit) !== commonDir)
    return { main, common, link: manualLink(dotGit, commonDir, "gitdir: ") };
  return { main, common };
}

/** Git 会沿登记路径清空内容，再尝试移除目录。末级软链会让后一步失败，必须在删除任何文件前拒绝。 */
function checkCheckoutDirectory(listed: string, expected: string) {
  const directory = listed.replace(path.sep === "/" ? /\/+$/ : /[\\/]+$/, "");
  const last = path.basename(directory);
  if (
    !last ||
    last === "." ||
    last === ".." ||
    !userFs.lstatSync(directory).isDirectory() ||
    userFs.realpathSync.native(directory) !== expected
  )
    throw new Error("Invalid registered worktree directory");
  if (directory !== expected) {
    // 登记本身经由工作树里的文件再绕回来时，Git 清到一半就会失去入口。
    const parents = workspacePathNow(path.dirname(directory));
    if (!parents || parents.some((entry) => entry !== expected && routeInside(expected, entry)))
      throw new Error("Worktree registration depends on its contents");
  }
}

/** 反向 gitdir 写相对路径时，Git 列表可能只给解析后的路径，还要核对文件原文。 */
function checkBackDirectory(gitDir: string, target: string, expected: string, listed?: string) {
  const raw = gitPath(gitDir, target);
  if (path.basename(raw) !== ".git") throw new Error("Invalid worktree backlink");
  const directory = path.dirname(raw);
  checkCheckoutDirectory(directory, expected);
  if (listed !== undefined && listed !== directory) checkCheckoutDirectory(listed, expected);
}

/** 最后一次要在所有异步核对之后、动手之前同步比，避免用等待期间已被替换的目录。 */
function manualInstance(
  repository: Repository,
  directory: string,
  gitDir: string,
  listed?: string,
) {
  const root = manualFolder(directory);
  const own = manualFolder(gitDir);
  const dotGit = path.join(root.real, ".git");
  if (own.real !== gitDir || path.dirname(gitDir) !== path.join(repository.commonDir, "worktrees"))
    throw new Error("Worktree gitdir moved");
  const back = manualLink(path.join(gitDir, "gitdir"), dotGit);
  if (listed !== undefined) checkBackDirectory(gitDir, back.target, directory, listed);
  return {
    repository: manualRepository(repository),
    root,
    own,
    link: manualLink(dotGit, gitDir, "gitdir: "),
    back,
    common: manualLink(path.join(gitDir, "commondir"), repository.commonDir),
  };
}

async function manualPanelLocation(cwd: string, commonDir: string) {
  const lines = (
    await git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--git-dir",
      "--show-toplevel",
    ])
  )
    .replace(/\r?\n$/, "")
    .split(/\r?\n/);
  const [common, own, top] = lines;
  if (
    lines.length !== 3 ||
    !common ||
    !own ||
    !top ||
    userFs.realpathSync.native(common) !== commonDir
  )
    throw manualContextChanged();
  return { gitDir: userFs.realpathSync.native(own), top: manualFolder(top) };
}

/** 删分支时 Git 还会逐层清掉空的引用和日志目录。入口可能经其中一层再用 .. 折返。 */
function checkoutUsesBranch(commonDir: string, branch: string, routes: WorkspaceRoute[]) {
  // Git 以分支名访问日志，但磁盘上的大小写、Unicode 拼写甚至日志根目录都可能不同。
  const identity = (file: string) => {
    try {
      const stat = userFs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat) return;
      if (!stat.ino) throw new Error("Cannot identify Git entry");
      return `${stat.dev}/${stat.ino}`;
    } catch (error) {
      // reftable 的 refs/heads 是占位文件，下面没有散落的引用文件。
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
  };
  const used = new Map<string, string[]>();
  for (const entry of new Set(routes.flatMap((route) => route ?? []))) {
    const id = identity(entry);
    if (id) {
      const names = used.get(id);
      if (names) names.push(entry);
      else used.set(id, [entry]);
    }
  }
  const inUse = (file: string) => {
    const entries = used.get(identity(file) ?? "");
    if (!entries) return false;
    const info = userFs.lstatSync(file);
    if (info.isDirectory() || info.nlink === 1) return true;
    // 同一文件的另一条硬链接可以独立保留。大小写不同但只列出一个名字的仍按同一项保护。
    const parent = path.dirname(file);
    const parentId = (dir: string) => {
      const stat = userFs.statSync(dir, { bigint: true });
      return `${stat.dev}/${stat.ino}`;
    };
    const name = (entry: string) =>
      path.basename(info.isFile() ? userFs.realpathSync.native(entry) : entry);
    return entries.some((entry) => {
      if (parentId(parent) !== parentId(path.dirname(entry))) return false;
      const a = name(file);
      const b = name(entry);
      if (a === b) return true;
      const names = userFs.readdirSync(parent);
      return !names.includes(a) || !names.includes(b);
    });
  };
  return ["refs/heads", "logs/refs/heads"].some((prefix) => {
    let file = path.join(commonDir, prefix);
    // Git 清理空目录到 heads 为止，引用和日志的 heads 根目录本身都会留下。
    const parents: string[] = [];
    for (const part of branch.split("/")) {
      file = path.join(file, part);
      parents.push(file);
    }
    // 只检查入口实际经过的最深一层。路径上另有登记时，删掉这条分支也不会让它消失。
    let end = parents.length - 1;
    while (end >= 0 && !inUse(parents[end]!)) end--;
    if (end < 0) return false;
    for (let index = parents.length - 1; index > end; index--) {
      const parent = parents[index - 1]!;
      // 打包后松散引用的目录可能已不存在，仍须核对剩下的上层目录和日志。
      if (!userFs.statSync(parent, { throwIfNoEntry: false })) continue;
      const child = identity(parents[index]!);
      // 引用事务结束时锁文件会消失，不能用它证明父目录还会存在。
      const files = userFs.readdirSync(parent).filter((name) => !name.endsWith(".lock"));
      if (files.length > 1) return false;
      if (files.length === 1) {
        const remaining = identity(path.join(parent, files[0]!));
        if (remaining && remaining !== child) return false;
      }
    }
    return true;
  });
}

function registrationDirectories(parent: string) {
  if (!userFs.lstatSync(parent, { throwIfNoEntry: false })) return [];
  return userFs
    .readdirSync(parent, { withFileTypes: true })
    .filter((item) => item.isDirectory() || item.isSymbolicLink())
    .map((item) => path.join(parent, item.name))
    .sort();
}

/** 主仓从 worktrees/<id> 反查工作树，工作树又从 .git 和 commondir 找回主仓。
 * 文件本身、文件里写的路径都可能借道另一棵工作树。没有房间使用的登记也要保留。 */
function registrationLinks(gitDir: string, entry?: string) {
  const routes: WorkspaceRoute[] = [];
  const pointers: { file: string; target: string; id: string }[] = [];
  let indirect = false;
  let marker: string | undefined;
  const add = (file: string, base?: string) => {
    const route = workspacePathNow(file);
    routes.push(route);
    const real = route?.at(-1);
    // Git 的原生相对登记要从私有目录走 .. 再进入工作树，反向同理。
    // 先完整解析并保留沿途占用，仅在原文正好是到实际终点的直达相对路径时免于绑定其他项。
    if (route?.length !== 1) {
      const direct = base && real && gitPath(base, path.relative(base, real));
      if (!direct || direct.split(pathSeparator).join("/") !== file.split(pathSeparator).join("/"))
        indirect = true;
    }
    return real;
  };
  const read = (file: string, prefix = "") => {
    const link = userFs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!link) return;
    const source = link.isSymbolicLink() ? add(file) : file;
    if (!source) return;
    const pointer = pointerVersion(link, source, prefix);
    if (!pointer) return;
    pointers.push({ file, ...pointer });
    return gitPath(path.dirname(file), pointer.target);
  };
  try {
    const own = add(gitDir);
    const back = read(path.join(gitDir, "gitdir"));
    const common = read(path.join(gitDir, "commondir"));
    // 常规的 ../.. 只从私有目录回到公共目录，没有额外依赖。
    if (common && (own !== gitDir || common !== gitPath(gitDir, "../.."))) add(common, gitDir);
    if (back) {
      marker = add(back, gitDir);
      if (marker && path.basename(back) === ".git") {
        const forward = read(back, "gitdir: ");
        if (forward) add(forward, path.dirname(back));
      }
    }
    const config = path.join(gitDir, "config.worktree");
    if (userFs.lstatSync(config, { throwIfNoEntry: false })?.isSymbolicLink()) add(config);
    if (entry) add(entry, gitDir);
  } catch {
    // 超限、循环、不可读等情况不能证明删除不会破坏现有登记。
    routes.push(undefined);
    indirect = true;
  }
  return { gitDir, routes, pointers, indirect, marker };
}

/** 主工作区和关联房间都可能经待删目录进入外部目录。保留最初的配置和路径，动手前再同步解析。 */
async function readCheckoutAccess(
  repository: Pick<Repository, "repo" | "commonDir">,
  configured: () => string[],
  root = repository.repo,
) {
  const workspaces = () => [...new Set(configured())].map(workspacePathNow);
  const endpoints = (routes: WorkspaceRoute[]) => routes.flatMap((route) => route?.slice(-1) ?? []);
  const initial = workspaces();
  const parent = path.join(repository.commonDir, "worktrees");
  const dirs = registrationDirectories(parent);
  const config = await checkoutConfig(repository, root, worktreeGit, endpoints(initial), dirs);
  const registration = (dir: string) => registrationLinks(dir, config.privateEntry(dir));
  const registrations = dirs.map(registration);
  // 自己的正反向入口始终绑定。其他登记仅绑定绕行路径，同批删掉独立的前一项不影响后续确认。
  const aliases = (directory: string) => {
    const dotGit = path.join(directory, ".git");
    return registrations.filter(({ indirect, marker }) => indirect || marker === dotGit);
  };
  const others = (removed?: string) =>
    removed ? registrations.filter((item) => item.gitDir !== removed) : registrations;
  const read = (paths: WorkspaceRoute[]) => {
    const entries = config.entries();
    const origin = entries.origin.map(workspacePathNow);
    const peers = entries.peers.map(workspacePathNow);
    if (userFs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink())
      peers.push(workspacePathNow(parent));
    // 和无法解析的工作区路径一样，不能确认哪些目录会切断入口，就不能清理。
    if (entries.uncertain) peers.push(undefined);
    const viaParent = [...paths, ...origin, ...peers].some((route) => route?.includes(parent));
    return { origin, peers, viaParent };
  };
  const routes = read(initial);
  // Git 会顺带删除空的 worktrees 父目录。最后一份登记影响占用，但登记数量不是仓库身份。
  const lastRegistration = () => {
    if (!routes.viaParent || !userFs.statSync(parent, { throwIfNoEntry: false })?.isDirectory())
      return;
    const names = userFs.readdirSync(parent);
    return names.length === 1 ? path.join(parent, names[0]!) : undefined;
  };
  const protectedRegistration = lastRegistration();
  const entries = [...routes.origin, ...routes.peers];
  const unchanged = (now: WorkspaceRoute[], removed?: string) =>
    config.unchanged(endpoints(now), removed) &&
    isDeepStrictEqual(routes, read(now)) &&
    isDeepStrictEqual(others(removed), registrationDirectories(parent).map(registration));
  return {
    originRoutes: routes.origin,
    routes: entries,
    aliases,
    registrations,
    managedRoutes: [...entries, ...initial],
    managedCurrent: () => {
      const now = workspaces();
      return isDeepStrictEqual(initial, now) && unchanged(now);
    },
    protectedRegistration,
    protectsParent: (gitDir: string) =>
      routes.viaParent && (protectedRegistration === gitDir || lastRegistration() === gitDir),
    matches: config.matches,
    current: (removed?: string) => unchanged(workspaces(), removed),
    protectsBranch: (branch: string, removed: string) => {
      const now = workspaces();
      return (
        !unchanged(now, removed) ||
        checkoutUsesBranch(repository.commonDir, branch, [
          ...entries,
          ...initial,
          ...now,
          ...others(removed).flatMap((item) => item.routes),
        ])
      );
    },
  };
}

/** worktree list 首项可能是独立的 Git 目录，也不反映 core.worktree。主工作区只认 Git 实际解析的根目录。 */
async function manualPanelCheckout(
  repository: Repository,
  workspace: string,
  root: string,
  access: CheckoutAccess,
) {
  const { repo, commonDir } = repository;
  const checkout = await manualPanelLocation(workspace, commonDir);
  const linked = checkout.gitDir !== commonDir;
  // 关联工作树只知道自己的根。若独立 Git 目录无法反查主工作区，拒绝把元数据目录当成主目录。
  const primary = linked ? await manualPanelLocation(repo, commonDir) : checkout;
  if (
    primary.gitDir !== commonDir ||
    containsWorkspace(commonDir, primary.top.real) ||
    (linked && checkout.top.real !== root)
  )
    throw manualContextChanged();
  // 主目录与房间入口不一定相同。删除前同步核对两端及有效配置，不能只认 worktree list 第一项。
  const read = () => {
    const identity = manualRepository(repository);
    const origin = linked
      ? manualInstance(repository, root, checkout.gitDir)
      : manualRepository({ ...repository, repo: root });
    // core.worktree 可指向没有 .git 的普通目录。若有 .git，则必须指回同一仓库。
    const main = manualFolder(primary.top.real);
    const binding = userFs.lstatSync(path.join(main.real, ".git"), { throwIfNoEntry: false })
      ? manualRepository({ ...repository, repo: main.real })
      : undefined;
    return { identity, origin, main, binding };
  };
  const snapshot = read();
  if (!isDeepStrictEqual(snapshot.main, primary.top)) throw manualContextChanged();
  return {
    snapshot: { ...snapshot, routes: access.originRoutes },
    access,
    current: (removed?: string) =>
      access.matches(checkout.gitDir, primary.top.real) &&
      access.current(removed) &&
      isDeepStrictEqual(snapshot, read()),
  };
}

/** 判断合入时比对的主分支：远端跟踪分支在前，本机分支在后。内容在哪一个上都不会丢 */
type MergeTarget = { ref: string; name: string; commit: string };
type MergeResult = {
  status: MergeCheck & Pick<WorktreeStatus, "mergedInto" | "unpushed">;
  /** 哪个主分支证明了已合入。删除时锁住它，免得刚核实完就被改掉 */
  evidence?: MergeTarget;
};

/** 先看远端的主分支：本机那条常常没更新，已经推上去的会被当成没合入 */
function targetRefs(target: string): Array<Omit<MergeTarget, "commit">> {
  return [
    { ref: `refs/remotes/origin/${target}`, name: `origin/${target}` },
    { ref: `refs/heads/${target}`, name: target },
  ];
}

function targetsFrom(tips: ReadonlyMap<string, string>, target: string): MergeTarget[] {
  return targetRefs(target).flatMap((item) => {
    const commit = tips.get(item.ref);
    return commit ? [{ ...item, commit }] : [];
  });
}

/** 只读查合入情况要用的：仓库和慢操作记录里写的目录 */
type RepositoryRef = Pick<ManagedWorktree, "repo" | "commonDir" | "path"> & {
  branch?: string | undefined;
};

type RuntimeTask = {
  ownerName: string;
  invocationId: string;
  /** 所属的房间会话（"main" 或子会话 UUID）；按会话分槽记住上次用的任务目录，防止跨子会话串用 worktree */
  sessionScope?: string;
  /** 同一件活的上游：子任务回执、回复唤醒的那一轮沿用它们的任务目录 */
  ancestorIds?: string[];
  /** 委派链更上面、这个 Agent 之前的别的活：它们的目录被清理了不影响这件新活，只告诉 Agent 一声 */
  earlierIds?: string[];
};
type RemovedWorktree = ManagedWorktree & { removed: true };

export type DependencySettings = {
  /** 测试注入；默认按锁文件安装，失败退回软链主目录 */
  prepare?: typeof prepareDependencies;
  /** hive_worktree_create 最多等多久；没装完就转后台，Agent 之后用 hive_worktree_list 查 */
  waitMs?: number;
  /** 安装命令的总时限 */
  timeoutMs?: number;
  /** 同时最多几条任务线在装依赖 */
  concurrency?: number;
};

export type WorktreeCleanupBatch = {
  id: string;
  roomId: string;
  ownerName: string;
  automatic: boolean;
  state: "available" | "queued" | "running" | "completed" | "expired";
  items: Array<{
    id: string;
    repo: string;
    path: string;
    branch: string;
    headCommit: string;
    /** 试了几轮都清不掉，已经报告过保留。之后静默重试，清掉了才再通知 */
    retained?: true;
  }>;
  results?: Array<{ path: string; removed: boolean; branchDeleted?: boolean; error?: string }>;
};

/** 丢弃一条分支真正会丢什么。remaining：主分支上没有一模一样改动的提交；unmatched：逐行核对的结果，查不出来时没有 */
type DiscardReview = {
  remaining: string[];
  unmatched?: WorktreeUnmatched;
  noNetChanges?: string;
  /** 提交太多、历史不全，或者有认不出来的文件名：没能逐个核对，remaining 就是全部 */
  unverified?: true;
  /** 没有哪个提交缺，却证明不了合入过：见 MergeHistory.missing */
  unproven?: true;
};

type BranchResult = { branchDeleted: boolean; branchError?: string; branchErrorText?: ServerText };
type RemovalResult = BranchResult & { removed: true };

function branchWarning(branchErrorText: ServerText): BranchResult {
  return { branchDeleted: false, branchError: zhText(branchErrorText), branchErrorText };
}

/** 能在放锁后删掉时以重试结果为准；普通的保留提示不能盖掉已经查明的原因。 */
function afterBranchRetry(first: BranchResult, retry: BranchResult) {
  return !retry.branchDeleted &&
    retry.branchErrorText?.key === "error.worktree.branchRetained" &&
    first.branchError &&
    first.branchErrorText?.key !== "error.worktree.branchRetained"
    ? first
    : retry;
}

function successfulRemoval(path: string, result: RemovalResult) {
  return {
    path,
    removed: true,
    branchDeleted: result.branchDeleted,
    ...(result.branchError ? { error: result.branchError } : {}),
  };
}

/** 临时读取失败时会出现的错误码。仓库、目录和分支都还没动过 */
const UNCERTAIN_CODES = new Set([
  "WORKTREE_GIT_FAILED",
  "WORKTREE_GIT_LIMIT",
  "WORKTREE_IDENTITY",
  "WORKTREE_REPOSITORY_INVALID",
]);

/** 单条 git 命令的时限：建、删任务目录这类写操作在大仓库上可能要十几秒 */
const GIT_TIMEOUT_MS = 20_000;

/**
 * Bridge 查任务目录（开工前选目录、一轮跑完复核）整个请求的时限：排队等仓库锁加上里面所有 git 命令。
 * Bridge 每次只等 17 秒（packages/superhive 的 task-workspace.ts），Server 得比它先放弃、回 503 和原因，
 * 不然 Bridge 只看得到自己的超时。留 7 秒给负载高时请求排队进来、计时器晚触发和回包
 * （故障单 3493d392 那次，同一时刻 ls 都要 12 秒）；正常一次查询的 git 只要几十毫秒。
 */
export const LOOKUP_DEADLINE_MS = 10_000;

/** 查任务目录这一次请求的截止时间（performance.now()）：这次查询里起的 git 都不许超过它，建、删任务目录不受影响 */
const lookupDeadline = new AsyncLocalStorage<{ at: number; ms: number }>();

function lookupTimeout(ms: number): HiveError {
  return new HiveError(
    "WORKTREE_GIT_LIMIT",
    serverText("error.worktree.lookupTimeout", { seconds: String(Math.round(ms / 1000)) }),
  );
}

/**
 * 查任务目录超过截止时间就先回「忙」。没做完的那份在后台收尾：正在跑的 git 到点被结束；还在排队等锁的，
 * 排到时第一条 git 就直接报超时（spawnGit 不再起新进程），不会白跑一遍
 */
function beforeLookupDeadline<Result>(work: Promise<Result>, ms: number): Promise<Result> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(lookupTimeout(ms)), ms);
    timer.unref?.();
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

export function worktreeGit(
  cwd: string,
  args: string[],
  input?: string,
  encoding?: GitEncoding,
): Promise<GitResult> {
  return recordedGit(cwd, args, input, encoding);
}

/** 仅供删除前的只读命令使用，不把登记和索引设置传给删除事务。 */
type IndexRead = {
  gitDir: string;
  commonDir: string;
  indexFile: string;
  track: (closed: Promise<void>) => void;
};

/** 三路一起取首错，等它们都不再启动新的读取。已启动的进程何时关闭由快照单独跟踪。 */
async function finishIndexReads<T extends Promise<unknown>[]>(...reads: T) {
  try {
    return await Promise.all(reads);
  } catch (error) {
    await Promise.allSettled(reads);
    throw error;
  }
}

async function recordedGit(
  cwd: string,
  args: string[],
  input?: string,
  encoding?: GitEncoding,
  index?: IndexRead,
): Promise<GitResult> {
  const started = performance.now();
  let failed = false;
  try {
    return await spawnGit(cwd, args, input, encoding, index);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    slowOps.record({
      kind: "git",
      name: gitOperationName(args),
      durationMs: performance.now() - started,
      repo: cwd,
      ...(failed ? { failed } : {}),
    });
  }
}

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    // git replace、grafts 能在本机改写历史的样子，没合入的分支会看着像主分支的祖先。只按真实的提交判断
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: NULL_DEVICE,
  };
}

/** 后台取远端分支时不弹任何登录框：要密码、要确认主机指纹的一律当作连不上 */
const NO_PROMPT_ENV = {
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS_REQUIRE: "force",
  SSH_ASKPASS: "false",
};

/** 起都没起来的那些：命令一定没跑过。没装 git、进程或文件句柄用完了都会这样 */
const neverStarted = new WeakSet<object>();

function gitProcess(cwd: string, args: string[], index?: IndexRead) {
  try {
    const child = startGit(cwd, args, index);
    // 没人听这个事件的话，整个 Server 会跟着退出
    child.on("error", (error) => {
      if (child.pid === undefined) neverStarted.add(error);
    });
    return child;
  } catch (error) {
    neverStarted.add(error as Error);
    throw error;
  }
}

function startGit(cwd: string, args: string[], index?: IndexRead) {
  return spawn(
    "git",
    [
      ...["-c", `core.hooksPath=${NULL_DEVICE}`, "-c", "core.fsmonitor=false"],
      // 设了 GIT_GRAFT_FILE，git 每次都先说一句 grafts 过时了，占掉报错里真正的原因
      ...["-c", "advice.graftFileDeprecated=false", "-C", cwd, ...args],
    ],
    {
      env: {
        ...gitEnv(),
        ...(index && {
          GIT_DIR: index.gitDir,
          GIT_COMMON_DIR: index.commonDir,
          GIT_WORK_TREE: cwd,
          GIT_INDEX_FILE: index.indexFile,
          GIT_OPTIONAL_LOCKS: "0",
        }),
        ...(args.includes("fetch") ? NO_PROMPT_ENV : {}),
        // 重新合一遍时不认系统里配的合并程序，见 MergeHistory.manualEdits。别的命令照常认，换行处理要靠它
        ...(args.includes("--remerge-diff") ? { GIT_ATTR_NOSYSTEM: "1" } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
}

/** 输出上限：防止一条命令把几百 MB 读进内存 */
const GIT_OUTPUT_LIMIT = 16 * 1024 * 1024;

function spawnGit(
  cwd: string,
  args: string[],
  input?: string,
  encoding: GitEncoding = "utf8",
  index?: IndexRead,
): Promise<GitResult> {
  const deadline = lookupDeadline.getStore();
  const limitMs =
    deadline === undefined
      ? GIT_TIMEOUT_MS
      : Math.min(GIT_TIMEOUT_MS, deadline.at - performance.now());
  // 这次查询已经到点：不再起新的 git
  if (deadline && limitMs <= 0) return Promise.reject(lookupTimeout(deadline.ms));
  return new Promise((resolve, reject) => {
    const child = gitProcess(cwd, args, index);
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let stopped = false;
    const stop = (timedOut: boolean) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch (error) {
        // 快照读取仍按原来的限额报错。即使终止请求失败，也只能等 close 后再清理。
        if (!index) throw error;
      }
      reject(
        timedOut && deadline && limitMs < GIT_TIMEOUT_MS
          ? lookupTimeout(deadline.ms)
          : new HiveError(
              "WORKTREE_GIT_LIMIT",
              serverText("error.worktree.operation", { reason: "Git timeout/output limit" }),
            ),
      );
    };
    const timer = setTimeout(() => stop(true), limitMs);
    const collect = (chunk: string, target: "stdout" | "stderr") => {
      bytes += Buffer.byteLength(chunk, encoding);
      if (bytes > GIT_OUTPUT_LIMIT) return stop(false);
      if (target === "stdout") stdout += chunk;
      else stderr += chunk;
    };
    child.on("error", (error) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      reject(error);
    });
    // 没起来的可能连输入输出都没有，等上面的 error
    if (child.pid === undefined) return;
    if (index) index.track(new Promise<void>((resolve) => child.once("close", () => resolve())));
    child.stdout.setEncoding(encoding);
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => collect(chunk, "stdout"));
    child.stderr.on("data", (chunk: string) => collect(chunk, "stderr"));
    child.stdin.on("error", () => undefined);
    child.on("close", (exit) => {
      if (stopped) return;
      clearTimeout(timer);
      resolve({ code: exit ?? -1, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

async function git(
  cwd: string,
  args: string[],
  input?: string,
  encoding?: GitEncoding,
): Promise<string> {
  return gitOutput(await worktreeGit(cwd, args, input, encoding));
}

function gitOutput(result: GitResult): string {
  if (result.code !== 0) {
    throw new HiveError(
      "WORKTREE_GIT_FAILED",
      serverText("error.worktree.operation", {
        reason: result.stderr.trim().slice(0, 1000) || `Git exit ${result.code}`,
      }),
    );
  }
  return result.stdout;
}

const pathSeparator = path.sep === "/" ? "/" : /[\\/]/;
const hasParentStep = (value: string) =>
  value.includes("..") && value.split(pathSeparator).includes("..");

/** Git 有时会原样返回反向 gitdir 里的绝对路径。先解析软链，再走 ..，不能猜成另一个同名目录。 */
function checkoutPath(listed: string) {
  if (!hasParentStep(listed)) return path.normalize(listed);
  try {
    return userFs.realpathSync.native(listed);
  } catch {
    // 不在磁盘上的工作树仍要保留分支和锁的信息。
    return listed;
  }
}

async function checkouts(repo: string): Promise<Checkout[]> {
  const output = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  return output
    .split("\0\0")
    .filter(Boolean)
    .map((block) => {
      const fields = block.split("\0");
      const listed = fields.find((field) => field.startsWith("worktree "))!.slice(9);
      return {
        listed,
        path: checkoutPath(listed),
        branch: branchName(fields.find((field) => field.startsWith("branch "))?.slice(7)),
        head: fields.find((field) => field.startsWith("HEAD "))?.slice(5),
        locked: fields.some((field) => field === "locked" || field.startsWith("locked ")),
      };
    });
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  const result = await worktreeGit(repo, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  if (result.code !== 0 && result.code !== 1)
    await git(repo, ["show-ref", "--verify", `refs/heads/${branch}`]);
  return result.code === 0;
}

async function validateBranch(repo: string, branch: string): Promise<void> {
  if (
    branch.startsWith("-") ||
    branch === "HEAD" ||
    (await worktreeGit(repo, ["check-ref-format", `refs/heads/${branch}`])).code !== 0
  ) {
    throw new HiveError(
      "WORKTREE_INVALID_REF",
      serverText("error.worktree.invalidRef", { ref: branch }),
    );
  }
}

async function commit(repo: string, ref: string): Promise<string> {
  if (ref.startsWith("-") || /[\0\r\n]/.test(ref)) {
    throw new HiveError("WORKTREE_INVALID_REF", serverText("error.worktree.invalidRef", { ref }));
  }
  return (await git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
}

/**
 * 各引用现在的提交。远端跟踪分支要是做成了符号引用就不算数：它可能指着本机的任务分支，
 * 拿来当证据等于分支自己证明自己，往里取还会盖掉那条分支
 */
async function readRefs(repo: string, patterns: string[]): Promise<Map<string, string>> {
  const refs = await git(repo, [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(symref)",
    ...patterns,
  ]);
  return new Map(
    refs
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\0") as [string, string, string])
      .filter(([ref, , symref]) => !(symref && ref.startsWith("refs/remotes/")))
      .map(([ref, commit]) => [ref, commit]),
  );
}

/**
 * 任何清理都不能删的分支：默认分支、main、master，以及牵扯到符号引用的（自己是别名，或者有别名指着它，标签也算）。
 */
async function protectedBranches(repo: string, target: string): Promise<ReadonlySet<string>> {
  const output = await git(repo, ["for-each-ref", "--format=%(symref)%00%(refname)"]);
  const aliases = output
    .split("\n")
    .filter((line) => line && !line.startsWith("\0"))
    .flatMap((line) => line.split("\0"))
    .map((ref) => foldName(ref).replace(/^refs\/(?:heads|remotes\/[^/]+)\//, ""));
  return new Set([...[target, "main", "master"].map(foldName), ...aliases]);
}

/** 名字里有解不出来的字节时，写回给 git 就成了另一条分支，也不能删 */
function isProtected(branches: ReadonlySet<string>, branch: string): boolean {
  return branches.has(foldName(branch)) || branch.includes("\uFFFD");
}

/** 有另一个名字在磁盘上和这条分支是同一个文件，或者它自己已经不在了 */
async function branchAmbiguous(repo: string, branch: string): Promise<boolean> {
  const refs = await readRefs(repo, ["refs/heads/"]);
  const spelled = [...refs.keys()]
    .flatMap((ref) => branchName(ref) ?? [])
    .filter((name) => foldName(name) === foldName(branch));
  return spelled.length !== 1 || spelled[0] !== branch;
}

/** rev-parse 每行输出一个值。移动工作树不会改掉私有登记名，末尾的空白也必须保留。 */
function gitLines(output: string): string[] {
  return output.replace(/\r?\n$/, "").split(/\r?\n/);
}

const commonDirOf = async (repo: string) => {
  const [common, extra] = gitLines(
    await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  if (!common || extra !== undefined || !path.isAbsolute(common))
    throw new Error("Invalid Git common directory");
  return common;
};

/** 有没有目录检出了这条分支，或者正在变基、二分它（这时 HEAD 是分离的，worktree list 看不出来） */
async function branchInUse(repo: string, branch: string): Promise<boolean> {
  const name = foldName(branch);
  const same = (other: string | undefined) => other !== undefined && foldName(other) === name;
  if ((await checkouts(repo)).some((item) => same(item.branch))) return true;
  const commonDir = await commonDirOf(repo);
  const linked = await readdir(path.join(commonDir, "worktrees")).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    },
  );
  const operations = await Promise.all(
    [commonDir, ...linked.map((id) => path.join(commonDir, "worktrees", id))].map(gitOperation),
  );
  return operations.some((operation) => same(operation?.branch));
}

/** 主分支现在的提交。本机那条必须在，读不到按出错处理，不能当成没有主分支 */
async function mergeTargets(repo: string, target: string): Promise<MergeTarget[]> {
  const refs = targetRefs(target);
  const tips = await readRefs(
    repo,
    refs.map((item) => item.ref),
  );
  if (!tips.has(`refs/heads/${target}`)) await commit(repo, `refs/heads/${target}`);
  return targetsFrom(tips, target);
}

/**
 * 锁住目标引用再做事：prepare 成功后 Git 会一直锁着，直到 abort 或管道关闭。
 * 仅在删除前的短窗口持锁。若目标已经移动、被占用或 Git 不支持事务，本次放弃清理。
 * 给了 branch 时，删这条分支也在同一个事务里：run 里调用 commit 才真的删，主分支动过就删不掉。
 */
async function withVerifiedTarget<T>(
  record: Pick<ManagedWorktree, "repo" | "path" | "target">,
  targets: MergeTarget[],
  run: (held: () => boolean, commit: () => Promise<boolean>) => Promise<T>,
  branch?: Pick<MergeTarget, "ref" | "commit">,
  checkout?: { gitDir: string; verifyHead: string | undefined },
  storage?: ManualRefStore,
): Promise<T> {
  const unsafe = () =>
    new TargetUnavailable(
      "WORKTREE_UNSAFE",
      serverText("error.worktree.targetBusy", { path: record.path, branch: record.target }),
    );
  if (
    !(targets.length || branch) ||
    [...targets, ...(branch ? [branch] : [])].some(
      ({ ref, commit }) => ref.includes("\0") || !/^[0-9a-f]+$/.test(commit),
    )
  )
    throw unsafe();
  const child = gitProcess(record.repo, [
    // 让 HEAD 指向待删工作树。进程的当前目录仍是主工作区，避免在 Windows 占住待删目录。
    ...(checkout ? [`--git-dir=${checkout.gitDir}`] : []),
    "-c",
    "core.filesRefLockTimeout=0",
    "update-ref",
    "--stdin",
    "-z",
  ]);
  // 没起来的连输入输出都可能没有
  if (child.pid === undefined) throw unsafe();
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const held = () =>
    child.exitCode === null && child.signalCode === null && !child.killed && child.stdin.writable;
  child.stderr.resume();
  let replies = "";
  let heard: () => void = () => undefined;
  let failed = false;
  const fail = () => {
    failed = true;
    heard();
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.once("close", fail);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    replies += chunk;
    if (replies.length > 1024) fail();
    else heard();
  });
  /** 发一串命令，等 Git 逐条答「ok」 */
  const ask = async (input: string, expected: string[]) => {
    if (failed || !held()) return false;
    replies = "";
    const answer = expected.map((name) => `${name}: ok\n`).join("");
    const timer = setTimeout(fail, GIT_TIMEOUT_MS);
    const settled = new Promise<void>((resolve) => {
      heard = () => {
        if (failed || replies.replaceAll("\r", "") === answer) resolve();
      };
    });
    child.stdin.write(input);
    await settled;
    clearTimeout(timer);
    return !failed;
  };
  let guard: ReturnType<ManualRefStore["transaction"]> | undefined;
  let committed = false;
  const intact = () => held() && (!guard || guard.intact());
  try {
    try {
      guard = storage?.transaction(branch?.ref);
    } catch {
      throw unsafe();
    }
    const verify =
      targets.map(({ ref, commit }) => `verify ${ref}\0${commit}\0`).join("") +
      (checkout?.verifyHead ? `verify HEAD\0${checkout.verifyHead}\0` : "");
    const remove = branch ? `option no-deref\0delete ${branch.ref}\0${branch.commit}\0` : "";
    if (!(await ask(`start\0${verify}${remove}prepare\0`, ["start", "prepare"]))) throw unsafe();
    try {
      guard?.prepared();
    } catch {
      throw unsafe();
    }
    // 锁住以后再认一遍：加锁前刚被换成符号引用的，verify 看不出来
    const locked = targets.length
      ? await readRefs(
          record.repo,
          targets.map(({ ref }) => ref),
        )
      : new Map<string, string>();
    if (!intact() || targets.some(({ ref, commit }) => locked.get(ref) !== commit)) throw unsafe();
    return await run(intact, async () => {
      if (!intact()) throw unsafe();
      committed = await ask("commit\0", ["commit"]);
      return committed;
    });
  } finally {
    // 路径已改向时，abort、断开管道和 SIGTERM 都会让 Git 按新路径撤锁。
    const displaced = !committed && guard && !guard.intact(true);
    try {
      if (displaced) child.kill("SIGKILL");
      else child.stdin.end(committed ? "" : "abort\0");
      const timeout = setTimeout(
        () => child.kill(displaced ? "SIGKILL" : "SIGTERM"),
        GIT_TIMEOUT_MS,
      );
      await closed;
      clearTimeout(timeout);
      if (displaced) guard?.discard();
    } finally {
      guard?.close();
    }
  }
}

/**
 * 初始化过子模块的目录 Git 一律拒绝移除，deinit 以后也一样。里面可能有没推送的提交，不能加 --force。
 * 动手之前就查，免得把没动过的目录记成清理中断，绑定在上面的任务也开不了工。
 */
async function refuseSubmodules(
  record: Pick<ManagedWorktree, "path">,
  gitDir: string,
): Promise<void> {
  if (await pathMissing(path.join(gitDir, "modules"))) return;
  throw new HiveError(
    "WORKTREE_GIT_FAILED",
    serverText("error.worktree.submodules", { path: record.path }),
  );
}

export async function worktreeRepository(workspace: string): Promise<Repository> {
  try {
    const cwd = await realpath(workspace);
    // 一条 rev-parse 同时问两件事，按参数顺序各输出一行
    const [bare, gitCommonDir, extra] = gitLines(
      await git(cwd, [
        "rev-parse",
        "--is-bare-repository",
        "--path-format=absolute",
        "--git-common-dir",
      ]),
    );
    if (bare !== "false" || !gitCommonDir || extra !== undefined)
      throw new Error("Invalid worktree repository");
    const commonDir = await realpath(gitCommonDir);
    const listed = await checkouts(cwd);
    const repo = await realpath(listed[0]!.path);
    let target: string | undefined;
    const remoteHead = await worktreeGit(repo, [
      "symbolic-ref",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ]);
    const remoteBranch =
      remoteHead.code === 0
        ? remoteHead.stdout.trim().replace(/^refs\/remotes\/origin\//, "")
        : undefined;
    for (const name of [
      ...new Set(
        [remoteBranch, "main", "master"].filter((value): value is string => Boolean(value)),
      ),
    ]) {
      if (await branchExists(repo, name)) {
        target = name;
        break;
      }
    }
    if (!target) throw new Error("No local default branch (origin/HEAD, main or master)");
    return { repo, commonDir, target };
  } catch (error) {
    // git 超时只说明机器忙，不说明仓库有问题：原样抛出，调用方据此判断可以稍后重试
    if (error instanceof HiveError && error.code === "WORKTREE_GIT_LIMIT") throw error;
    throw new HiveError(
      "WORKTREE_REPOSITORY_INVALID",
      serverText("error.worktree.repository", {
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

/**
 * 删掉分支，前提是它还停在核对过的提交上：比对和删除在同一次引用更新里，中间有新提交就不删。
 * 不用 git branch -d：它只认提交号，变基、squash 合入的，或本机主分支没更新时都会拒绝；调用前已核实内容在主分支上，
 * 或者房主确认过要丢弃。主分支这时要么正锁着，要么用 targets 给出来，和删分支放进同一个事务里核对。
 */
async function deleteVerifiedBranch(
  record: Pick<ManagedWorktree, "repo" | "path" | "branch" | "target">,
  tip: string,
  access: CheckoutAccess,
  removedGitDir: string,
  sameDepth: () => boolean,
  targets: MergeTarget[] = [],
  verifyRepository?: (commonDir?: string, deleted?: boolean) => void,
  storage?: ManualRefStore,
): Promise<BranchResult> {
  const { repo, branch } = record;
  const busy = serverText("error.worktree.branchRetained", { branch });
  const ref = `refs/heads/${branch}`;
  const warning = (branchDeleted: boolean, branchError: string, text?: ServerText) => ({
    branchDeleted,
    branchError,
    ...(text ? { branchErrorText: text } : {}),
  });
  const retained = (text = busy) => warning(false, zhText(text), text);
  // 最后一条同级引用或日志消失时，Git 会连父目录一起删。浅克隆的具体原因优先于普通占用。
  const pathConflict = (commonDir: string, inUse = false) => {
    if (shallowUsesBranch(commonDir, ref))
      return retained(serverText("error.worktree.branchShallowBoundary", { branch }));
    return inUse || access.protectsBranch(branch, removedGitDir) ? retained() : undefined;
  };
  /** 有没有理由留着它。git worktree add --force、大小写不同的写法都能让两个目录用同一条分支，删了会弄坏另一个 */
  const kept = async (commonDir: string) => {
    if (isProtected(await protectedBranches(repo, record.target), branch))
      return retained(serverText("error.worktree.branchProtected", { branch }));
    const inUse =
      (await branchAmbiguous(repo, branch)) ||
      (await branchInUse(repo, branch)) ||
      (await aliased(commonDir, branch));
    return pathConflict(commonDir, inUse);
  };
  let deleted = false;
  try {
    verifyRepository?.();
    const commonDir = await commonDirOf(repo);
    let reason = await kept(commonDir);
    if (reason) return reason;
    verifyRepository?.(commonDir);
    deleted = await withVerifiedTarget(
      record,
      targets,
      async (_, finish) => {
        // 目录一删，这条分支就空出来了，刚才看的时候可能正有人切过来。锁住以后再认一遍
        reason = await kept(commonDir);
        if (storage && !reason && (await commit(repo, ref)) !== tip) return false;
        // 等 kept 返回和手工 rev-parse 时，同级日志仍可能被移走。末检到 finish 写入 commit 之间不能再让出执行权。
        reason ??= pathConflict(commonDir);
        verifyRepository?.(commonDir);
        return !reason && sameDepth() && finish();
      },
      { ref, commit: tip },
      undefined,
      storage,
    );
    if (!deleted) return reason ?? retained();
    // 切到一条分支、给它起个别名都不用锁它，删的那一刻仍可能刚被用上。查不清楚也一样，补回同一个提交，什么都没丢
    const needed = await Promise.all([branchInUse(repo, branch), aliased(commonDir, branch)]).catch(
      () => [true],
    );
    if (needed.includes(true)) {
      const create = ["update-ref", "--no-deref", ref, tip, "0".repeat(tip.length)];
      verifyRepository?.(commonDir, true);
      const restored = await worktreeGit(repo, create);
      if (restored.code === 0 || (await branchExists(repo, branch))) return retained();
      return { branchDeleted: true, branchError: restored.stderr.trim() };
    }
    // 放锁后同名分支可能已经重建，不能再清它的配置或告诉房主分支已删。
    if (storage && (await branchExists(repo, branch))) return retained();
    // 和 git branch -d 一样，把这条分支的上游配置也清掉；没配置过会报错，不用管
    verifyRepository?.(commonDir, true);
    await worktreeGit(repo, ["config", "--local", "--remove-section", `branch.${branch}`]).catch(
      () => undefined,
    );
    return { branchDeleted: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const detail = error instanceof HiveError ? error.text : undefined;
    if (deleted) return warning(true, reason, detail);
    return error instanceof TargetUnavailable
      ? retained()
      : warning(
          false,
          `${zhText(busy)} ${reason}`,
          serverText("error.worktree.branchDeleteFailed", { branch, reason: detail ?? reason }),
        );
  }
}

/**
 * 取一次远端主分支。先取到只有这里用的临时引用，再换到 ref 上：取要好几秒，直接往 ref 里取的话，
 * 它这期间被改成指向本机分支的符号引用，就会盖掉那条分支。这期间别的 Git 也取过一次的，用它取到的。
 */
async function fetchTarget(repo: string, branch: string, ref: string): Promise<boolean> {
  const temporary = `refs/superhive/fetched/${randomUUID()}`;
  try {
    const known = (await readRefs(repo, [ref])).get(ref);
    if (!known) return false;
    const { code } = await worktreeGit(repo, [
      // 新版 Git 会顺手改 origin/HEAD，那会换掉默认分支
      "-c",
      "remote.origin.followRemoteHEAD=never",
      "fetch",
      // 不套用仓库里配置的映射：有人把 main 映射到了本机分支，取一次就会盖掉它
      "--refmap=",
      "--no-prune",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-auto-gc",
      "--no-write-fetch-head",
      "origin",
      `+refs/heads/${branch}:${temporary}`,
    ]);
    if (code !== 0) return false;
    const refs = await readRefs(repo, [ref, temporary]);
    const [current, fetched] = [refs.get(ref), refs.get(temporary)];
    if (!current || !fetched) return false;
    if (current !== known || current === fetched) return true;
    // --no-deref：就算刚刚又变成了符号引用，换掉的也是它自己，不是它指着的分支
    const update = ["update-ref", "--no-deref", "-m", "fetch origin", ref, fetched, known];
    if ((await worktreeGit(repo, update)).code === 0) return true;
    const latest = (await readRefs(repo, [ref])).get(ref);
    return !!latest && latest !== known;
  } catch {
    return false;
  } finally {
    await worktreeGit(repo, ["update-ref", "--no-deref", "-d", temporary]).catch(() => undefined);
  }
}

/** fingerprint：目标分支名和两边分支的提交；有人提交或合入就对不上，立刻重新检查 */
type CachedStatus = { status: InspectedStatus; at: number; fingerprint: string };

/** 点「刷新」时最多等远端几毫秒；没等到就先按本机记着的远端分支列，取到后下一次轮询自然更新 */
const REMOTE_WAIT_MS = 3_000;

/** 同时检查几条任务线：一条要跑十几个 git 进程，全部并发会把机器拖慢，逐条串行又太久 */
const STATUS_CONCURRENCY = 4;
/** 后台串行检查，每连续工作约 60ms 在两条任务线之间让出 50ms。写锁和手动列表不等待。 */
const SCAN_SLICE_MS = 60;
const SCAN_PAUSE_MS = 50;
/** 合入判断按（分支提交, 目标提交）缓存：两边都没动结论就不会变，上限防止无限增长 */
const MERGE_CACHE_LIMIT = 1_000;
/** 列出的挡住清理的忽略文件最多几条：够人看清是什么，不把整个目录树塞进状态 */
const IGNORED_FILES_LIMIT = 20;
/** 丢弃前给房主看的提交最多列几条 */
const DISCARD_PREVIEW_LIMIT = 20;
/** 记住最近几次「丢弃会丢什么」的核对结果：预览刚算过，确认时主分支没动就不用再算一遍 */
const DISCARD_REVIEW_LIMIT = 50;

function dependencyMessage(outcome: DependencyOutcome, durationMs: number) {
  const reason = serverText(
    `worktree.deps.reason.${outcome.reason ?? "error"}` as "worktree.deps.reason.error",
    { manager: outcome.manager ?? "npm" },
  );
  switch (outcome.state) {
    case "installed":
      return serverText("worktree.deps.installed", {
        command: outcome.command ?? "",
        seconds: String(Math.max(1, Math.round(durationMs / 1000))),
      });
    case "linked":
      return outcome.command
        ? serverText("worktree.deps.linked", { command: outcome.command, reason })
        : serverText("worktree.deps.linkedNoInstall");
    case "skipped":
      return serverText(
        outcome.reason === "present" ? "worktree.deps.present" : "worktree.deps.notNode",
      );
    default:
      return serverText("worktree.deps.failed", { reason });
  }
}

/**
 * 上次建立或清理半途而废（git 被杀、Server 重启）的目录。只在写锁里或 status 判断时用：
 * 写锁外看到的 creating/removing 可能正在进行，所以这里只认 removing 和 error
 */
function unfinished(record: ManagedWorktree): boolean {
  return record.phase === "removing" || record.phase === "error";
}

/** 创建、丢弃失败和旧版的 error 都没有清理凭据，不能凭阶段推断删到了一半。 */
function interruptedRemoval(record: ManagedWorktree, headCommit: string) {
  const pending = record.pendingRemoval;
  return unfinished(record) &&
    pending?.roomId === record.roomId &&
    pending.branch === record.branch &&
    pending.headCommit === headCommit
    ? pending
    : undefined;
}

/**
 * 缺了哪些已跟踪的文件，还有装着它们的文件夹现在是什么样。补回来以后又删掉的，缺的还是那几个，文件夹却动过了，
 * 不能当成原来那次。只用来比是不是同一回事，名字可能有几万个，不存原文
 */
export function missingKey(directory: string, files: string[]): string {
  const folders = new Map<string, string>();
  const stateOf = (folder: string): string => {
    const known = folders.get(folder);
    if (known !== undefined) return known;
    const info = userFs.lstatSync(path.join(directory, folder), {
      bigint: true,
      throwIfNoEntry: false,
    });
    // 文件夹也没了，就看还在的那一层
    const state = info
      ? `${folder}/${info.dev}/${info.ino}/${info.ctimeNs}`
      : folder === "."
        ? ""
        : stateOf(path.dirname(folder));
    folders.set(folder, state);
    return state;
  };
  for (const file of files) stateOf(path.dirname(file));
  return createHash("sha256")
    .update(JSON.stringify([[...files].sort(), [...new Set(folders.values())].sort()]))
    .digest("hex");
}

/** 动手以后停下来了，但 git 还没开始删目录：最多少了几个忽略文件，目录和分支都留着，照常能用 */
class RemovalInterrupted extends HiveError {}
/** git 删到一半停下了。missing 是紧接着看到缺了哪些文件，没看成就没有 */
class RemovalHalfway extends HiveError {
  constructor(
    text: ServerText,
    readonly missing?: string,
  ) {
    super("WORKTREE_GIT_FAILED", text);
  }
}

function removalInterrupted(directory: string) {
  return new RemovalInterrupted(
    "WORKTREE_UNSAFE",
    serverText("error.worktree.removalInterrupted", { path: directory }),
  );
}

function reviewLegacy(record: ManagedWorktree) {
  return new HiveError(
    "WORKTREE_UNSAFE",
    serverText("error.worktree.reviewLegacy", { path: record.path }),
  );
}

/** 房主看完清单后，残留文件又有变化 */
function leftoversChanged() {
  return new HiveError("WORKTREE_UNSAFE", serverText("error.worktree.leftoversChanged"));
}

/** 审计日志里记下删了哪些残留文件：本地配置全写上，其余写目录或文件名 */
function leftoverNames(leftovers: WorktreeLeftovers): string {
  return [...new Set([...leftovers.sensitive, ...leftovers.items.map((item) => item.path)])].join(
    ", ",
  );
}

type WorkspaceRoute = readonly string[] | undefined;

/** 终点可能在工作树外，但进入它还要用到工作树里的软链或目录。保留实际经过的路径，缺失的后缀也按顺序走。 */
function workspaceRoute(workspace: string, real?: string): WorkspaceRoute {
  // 常见的无别名路径只需核对终点与它的祖先。
  if (real === workspace) return [workspace];
  const route = new Set([workspace]);
  let current = path.parse(workspace).root || process.cwd();
  const pending: string[] = [];
  const expand = (value: string) => {
    const root = path.parse(value).root;
    if (root) current = path.resolve(root);
    const parts = value.slice(root.length).split(pathSeparator);
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i]!;
      if (part && part !== ".") pending.push(part);
    }
  };
  expand(workspace);
  let links = 0;
  let missing = 0;
  while (pending.length) {
    const part = pending.pop()!;
    if (part === "..") {
      current = path.dirname(current);
      if (missing) missing--;
      continue;
    }
    const next = path.join(current, part);
    const stat = missing ? undefined : userFs.lstatSync(next, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      route.add(next);
      if (++links > 40) throw new Error("Too many workspace links");
      expand(userFs.readlinkSync(next));
      continue;
    }
    // 走出缺失的部分后，还要继续核对已有路径的大小写和软链。
    if (!stat?.isDirectory()) missing++;
    current = stat ? userFs.realpathSync.native(next) : next;
    route.add(current);
  }
  if (real !== undefined && current !== real) return undefined;
  // 最后一项供查找工作区所属的仓库。即使经 .. 回到已经走过的目录，也要保留真正的终点。
  route.delete(current);
  route.add(current);
  return [...route];
}

function workspaceFallback(workspace: string, error: unknown): WorkspaceRoute {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
  try {
    return workspaceRoute(workspace);
  } catch {
    return undefined;
  }
}

/** 扫描时异步核对工作区，删除前还要同步按同一规则重查。无法核实的路径必须保留。 */
async function workspacePath(workspace: string): Promise<WorkspaceRoute> {
  try {
    return workspaceRoute(workspace, await realpath(workspace));
  } catch (error) {
    return workspaceFallback(workspace, error);
  }
}

function workspacePathNow(workspace: string): WorkspaceRoute {
  try {
    return workspaceRoute(workspace, userFs.realpathSync.native(workspace));
  } catch (error) {
    return workspaceFallback(workspace, error);
  }
}

function containsWorkspace(directory: string, workspace: string): boolean {
  const relative = path.relative(directory, workspace);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** 房间可设在主工作区或另一个工作树的子目录。中间新建仓库时，配置和真实路径都可以没变。 */
function manualWorkspace(workspace: string) {
  const folders = [];
  let folder = manualFolder(workspace);
  for (;;) {
    folders.push(folder);
    const at = folder.real;
    const dotGit = path.join(at, ".git");
    const marker = userFs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (marker?.isDirectory()) return { folders, common: manualFolder(dotGit) };
    if (marker) {
      const follow = (file: string, prefix = "") => {
        const link = readManualLink(file, prefix);
        return { ...manualFolder(link.real), link };
      };
      const own = follow(dotGit, "gitdir: ");
      const shared = path.join(own.real, "commondir");
      const common = userFs.lstatSync(shared, { throwIfNoEntry: false }) ? follow(shared) : own;
      return { folders, own, common };
    }
    const parent = path.dirname(at);
    const has = (name: string) => userFs.lstatSync(path.join(at, name), { throwIfNoEntry: false });
    if (parent === at || (has("HEAD") && (has("commondir") || (has("objects") && has("refs")))))
      throw new Error("Unexpected workspace repository");
    folder = manualFolder(parent);
  }
}

/** 带 .. 的原始路径已按实际顺序逐段记录，不能再用 relative 折叠到无关的同名目录。 */
function routeInside(directory: string, entry: string) {
  return !hasParentStep(entry) && containsWorkspace(directory, entry);
}

/** Git 会一起移除工作树和私有登记目录。入口依赖其中任一处都要保留。 */
function occupiesCheckout(
  route: WorkspaceRoute,
  {
    path: directory,
    listed = directory,
    gitDir,
  }: { path: string; listed?: string; gitDir: string | undefined },
) {
  return (
    !route ||
    route.some(
      (entry) =>
        entry === listed ||
        entry.startsWith(listed + path.sep) ||
        routeInside(directory, entry) ||
        (gitDir !== undefined && routeInside(gitDir, entry)),
    )
  );
}

/** 只排除目标自己的登记。房间、Agent 和其余登记使用同一路径仍然算占用。 */
function registrationInUse(access: CheckoutAccess, item: Pick<ManualCheckout, "path" | "gitDir">) {
  if (!item.gitDir) return false; // 身份核对未通过的行保留原来的错误。
  const marker = path.join(item.path, ".git");
  return access.registrations.some(({ gitDir, routes }) => {
    if (gitDir !== item.gitDir) return routes.some((route) => occupiesCheckout(route, item));
    // 自身的反向登记必然到达 .git，但不能靠待删的文件或软链才能读到登记。
    return routes.some(
      (route) =>
        !route ||
        route.some(
          (entry) => entry !== item.path && entry !== marker && routeInside(item.path, entry),
        ),
    );
  });
}

/** 列表、预览和删除前都按同一规则核对，配置没改也要重新解析软链。 */
function manualOccupancy(access: CheckoutAccess, resolved: WorkspaceRoute[]) {
  const routes = [...access.routes, ...resolved];
  return (item: ManualCheckout) =>
    (item.gitDir !== undefined && access.protectsParent(item.gitDir)) ||
    registrationInUse(access, item) ||
    routes.some((route) => occupiesCheckout(route, item));
}

function checkPrimaryEntry(access: CheckoutAccess, directory: string, gitDir: string) {
  if (
    access.protectsParent(gitDir) ||
    registrationInUse(access, { path: directory, gitDir }) ||
    access.managedRoutes.some((route) => occupiesCheckout(route, { path: directory, gitDir })) ||
    !access.managedCurrent()
  )
    throw new ProtectedCheckout(
      "WORKTREE_UNSAFE",
      serverText("error.worktree.unsafe", { path: directory }),
    );
}

/** Git 不会保护新来的忽略文件。核对完最深一层时，先读过的目录也必须仍是读清单时的版本。 */
function checkManualContents(directory: string, contents: ReadonlyMap<string, Dirent[]>) {
  const version = (relative: string) => {
    const info = userFs.lstatSync(path.join(directory, relative), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!info?.isDirectory() || !info.ino) throw new UnexpectedFile(relative);
    return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join("/");
  };
  // 按快照从根向下走。先记版本再读，父目录的条目有变就不再进入它的子目录。
  const versions = new Map<string, string>();
  for (const [relative, before] of contents) {
    versions.set(relative, version(relative));
    const now = userFs.readdirSync(path.join(directory, relative), { withFileTypes: true });
    if (!isDeepStrictEqual(before, now)) throw new UnexpectedFile(relative);
  }
  for (const [relative, before] of versions)
    if (version(relative) !== before) throw new UnexpectedFile(relative);
}

function identifyCheckout(directory: string): PinnedCheckout {
  try {
    return identify(directory);
  } catch (error) {
    throw new HiveError(
      "WORKTREE_GIT_FAILED",
      serverText("error.worktree.operation", {
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

/** 动手删之前先记下是哪一个目录，要早于任何核对。目录已经没了时没有，由后面的核对去报 */
function pinCheckout(directory: string, commonDir: string) {
  try {
    const root = identify(directory);
    return { ...root, registration: pinRegistration(root.real, commonDir) };
  } catch {
    return undefined;
  }
}

async function pathMissing(directory: string): Promise<boolean> {
  try {
    await lstat(directory);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/** 已合入、空闲，只被忽略文件挡着：房主看过清单、确认后可以连文件一起删 */
function clearable(status: WorktreeStatus): boolean {
  return (
    status.merged &&
    status.ignored &&
    !status.error &&
    !status.missing &&
    !status.operation &&
    !status.dirty &&
    !status.untracked &&
    status.activeInvocationIds.length === 0
  );
}

/**
 * 尚未合入、但能确认后整条丢弃：目录完好、没有未提交的改动、没有任务占用（是否还在装依赖由调用方再看）。
 * 有忽略文件的也行，确认前会列出清单
 */
function discardable(status: WorktreeStatus): boolean {
  return (
    !status.merged &&
    !status.error &&
    !status.missing &&
    !status.branchSwitched &&
    !status.operation &&
    Boolean(status.headCommit) &&
    !status.dirty &&
    !status.untracked &&
    status.activeInvocationIds.length === 0 &&
    (status.worktree.phase === "ready" ||
      (status.worktree.phase === "error" &&
        status.worktree.discardFailed === true &&
        !status.worktree.pendingRemoval))
  );
}

function cleanAndMerged(status: WorktreeStatus): boolean {
  return (
    status.merged &&
    !status.error &&
    !status.operation &&
    !status.dirty &&
    !status.untracked &&
    !status.ignored
  );
}

/**
 * 后台只认 git worktree add 的常规布局。逐字核对登记目录和共用仓库之间的两个指针，
 * 不解析来自文件的路径。目录重名、相对路径、读不到等一律回到 rev-parse；
 * 反向指针、实例标记和操作状态仍由 identity 每轮检查。删除从不走这里。
 */
async function scanGitDir(record: ManagedWorktree): Promise<string | undefined> {
  const own = path.join(record.commonDir, "worktrees", path.basename(record.path));
  const matches = async (file: string, expected: string) => {
    const info = await lstat(file);
    return (
      info.isFile() &&
      info.size === Buffer.byteLength(expected) &&
      (await readFile(file, "utf8")) === expected
    );
  };
  try {
    if (
      (await matches(path.join(record.path, ".git"), `gitdir: ${own}\n`)) &&
      (await realpath(own)) === own &&
      (await matches(path.join(own, "commondir"), "../..\n"))
    )
      return own;
  } catch {
    // 按原路径交给 Git 确认。
  }
  return undefined;
}

export class WorktreeManager {
  /** 写操作（建、删、选目录绑定任务）按仓库串行；只读的状态查询不进这个队列 */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly statusCache = new Map<string, CachedStatus>();
  /** 每条任务线的写版本：写操作前后各加一，算到一半版本变了的状态不进缓存 */
  private readonly statusEpochs = new Map<string, number>();
  private readonly statusInflight = new Map<string, Promise<WorktreeStatus>>();
  /** 仓库 + 目标分支 → 进行中的列表扫描；generation 是开始时的写版本，见 sharedList */
  private readonly listInflight = new Map<
    string,
    { generation: number; running: Promise<WorktreeStatus[]> }
  >();
  private readonly repositoryInflight = new Map<string, Promise<Repository>>();
  /** 任何任务线被写操作碰过就加一：之前的扫描结果不再共用 */
  private listGeneration = 0;
  /** 正在被写操作改动的任务线（id → 进行中的写操作数）：这期间读到的状态不算可清理、也不进缓存 */
  private readonly writes = new Map<string, number>();
  private readonly mergeCache = new Map<string, MergeCheck>();
  private readonly history = new MergeHistory(git, worktreeGit);
  private readonly discardReviews = new Map<string, DiscardReview>();
  /** 每个仓库最近一次取远端主分支：什么时候、成没成 */
  private readonly remotes = new Map<
    string,
    { checkedAt?: string; failed?: true; running?: Promise<void> }
  >();
  private readonly manualCache = new Map<
    string,
    { status: ManualWorktree; at: number; fingerprint: string }
  >();
  /** 正在核对的。几个窗口同时打开时，同一个目录只核对一次 */
  private readonly manualInflight = new Map<
    string,
    { status: Promise<ManualWorktree>; fingerprint: string }
  >();
  private scanning: Promise<void> | undefined;
  private closed = false;
  /** 正在准备依赖的任务线：装的时候目录在变，不算可清理 */
  private readonly dependencyJobs = new Map<string, Promise<WorktreeDependencies>>();
  /** 接着清理没做完的目录时上次失败的原因，同样的原因不重复记审计日志 */
  private readonly resumeFailures = new Map<string, string>();
  /** 批次和任务目录 → 同批其他项为它等了几轮。只在本进程里计数，重启后重新数 */
  private readonly heldScans = new Map<string, number>();
  private installing = 0;
  private readonly installQueue: Array<() => void> = [];
  private readonly stopInstalls = new AbortController();

  constructor(
    private readonly options: {
      database: HiveDatabase;
      activeInvocations: (worktree: ManagedWorktree) => string[];
      onBoardChanged?: (roomId: string) => void;
      /**
       * 后台扫描发现任务线的分支已合入（分支上有过提交、不只是停在起点）：白板据此把对应条目转成已完成。
       * clean = 目录里没有未提交、未跟踪的改动
       */
      onMerged?: (record: ManagedWorktree, headCommit: string, clean: boolean) => void;
      onCleanup?: (batch: WorktreeCleanupBatch) => void;
      /** Server 替人做了决定（比如不再沿用某个任务目录）：记审计日志 */
      audit?: (message: string, details: Record<string, string>) => void;
      /** 只读状态（未提交/未跟踪/忽略文件）的缓存时长；写操作会立即作废对应任务线的缓存 */
      statusCacheMs?: number;
      /**
       * 沙箱预览：数据库是副本，但登记的路径指向真实仓库。只许读状态，不建、不删、不自动清理，
       * 免得副本里的记录把真实的任务目录删掉。
       */
      readOnly?: boolean;
      /** 手工目录和自动清理都要保护本机 Agent 的工作目录。 */
      agentDirectories?: () => string[];
      /** 新任务目录自动准备依赖；省略或 false 不准备 */
      dependencies?: DependencySettings | false;
      /** 查任务目录整个请求的时限；默认 LOOKUP_DEADLINE_MS，测试注入 */
      lookupDeadlineMs?: number;
    },
  ) {
    options.database.connection().exec(`CREATE TABLE IF NOT EXISTS managed_worktrees (
      id TEXT PRIMARY KEY, repo TEXT NOT NULL, agent_name TEXT NOT NULL, slug TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE, branch TEXT NOT NULL, record TEXT NOT NULL,
      UNIQUE(repo, agent_name, slug), UNIQUE(repo, branch)
    )`);
    options.database.connection().exec(`CREATE TABLE IF NOT EXISTS managed_worktree_focus (
      room_id TEXT NOT NULL, agent_name TEXT NOT NULL, worktree_id TEXT NOT NULL,
      PRIMARY KEY(room_id, agent_name)
    )`);
    options.database.connection().exec(`CREATE TABLE IF NOT EXISTS managed_worktree_session_focus (
      room_id TEXT NOT NULL, agent_name TEXT NOT NULL, session_scope TEXT NOT NULL, worktree_id TEXT NOT NULL,
      PRIMARY KEY(room_id, agent_name, session_scope)
    )`);
    options.database.connection().exec(`CREATE TABLE IF NOT EXISTS managed_worktree_bindings (
      invocation_id TEXT PRIMARY KEY, worktree_id TEXT NOT NULL
    )`);
    options.database.connection().exec(`CREATE TABLE IF NOT EXISTS managed_worktree_removals (
      id TEXT PRIMARY KEY, repo TEXT NOT NULL, record TEXT NOT NULL
    )`);
    options.database.connection().exec(`CREATE TABLE IF NOT EXISTS managed_worktree_notices (
      worktree_id TEXT PRIMARY KEY, head_commit TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS managed_worktree_cleanup (
      id TEXT PRIMARY KEY, record TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS managed_worktree_dependencies (
      worktree_id TEXT PRIMARY KEY, record TEXT NOT NULL
    )`);
    // 上次没装完 Server 就退出了：装到一半的状态不能一直挂着「准备中」
    for (const row of options.database
      .connection()
      .prepare("SELECT worktree_id, record FROM managed_worktree_dependencies")
      .all() as Array<{ worktree_id: string; record: string }>) {
      const record = worktreeDependenciesSchema.parse(JSON.parse(row.record));
      if (record.state !== "preparing") continue;
      this.saveDependencies(row.worktree_id, {
        ...record,
        state: "failed",
        finishedAt: new Date().toISOString(),
        message: zhText(serverText("worktree.deps.interrupted")),
      });
    }
    // 上次清理只删到忽略文件 Server 就退出了：目录还是好的，恢复成清理之前的样子
    if (!options.readOnly)
      for (const { id } of options.database
        .connection()
        .prepare(
          "SELECT id FROM managed_worktrees WHERE json_extract(record, '$.clearing') IS NOT NULL",
        )
        .all() as Array<{ id: string }>)
        this.stopClearing(id);
  }

  allRecords(): ManagedWorktree[] {
    return (
      this.options.database
        .connection()
        .prepare("SELECT record FROM managed_worktrees ORDER BY rowid")
        .all() as Array<{ record: string }>
    ).map((row) => managedWorktreeSchema.parse(JSON.parse(row.record)));
  }

  autoCleanup(roomId: string): boolean {
    return Boolean(
      (
        this.options.database
          .connection()
          .prepare("SELECT auto_cleanup FROM managed_worktree_preferences WHERE room_id = ?")
          .get(roomId) as { auto_cleanup: number } | undefined
      )?.auto_cleanup,
    );
  }

  /** 归档房间也可能重新打开。只在一次扫描中共用，执行清理前再解析。 */
  private async workspacePaths() {
    const paths = new Set(this.configuredDirectories());
    return new Map(
      await Promise.all([...paths].map(async (p) => [p, await workspacePath(p)] as const)),
    );
  }

  private canAutoRemove(
    record: ManagedWorktree,
    headCommit: string,
    gitDir: string | undefined,
    paths?: ReadonlyMap<string, WorkspaceRoute>,
  ): boolean {
    if (
      !gitDir ||
      !record.checkoutMarked ||
      headCommit === record.baseCommit ||
      !this.autoCleanup(record.roomId)
    )
      return false;
    if (record.phase !== "ready" && !record.clearing && !interruptedRemoval(record, headCommit))
      return false;
    // 扫描时没解析过的新路径先保留。最终检查不用快照，软链的指向可能已经改变。
    return !this.configuredDirectories().some((workspace) =>
      occupiesCheckout(paths ? paths.get(workspace) : workspacePathNow(workspace), {
        path: record.path,
        gitDir,
      }),
    );
  }

  /** 写锁只串行化 Git 操作。删房、转交、改名等可以在等待 Git 时改变或撤销登记。 */
  private stillRegistered(record: ManagedWorktree): boolean {
    const row = this.options.database
      .connection()
      .prepare("SELECT record FROM managed_worktrees WHERE id = ?")
      .get(record.id) as { record: string } | undefined;
    return !!row && isDeepStrictEqual(managedWorktreeSchema.parse(JSON.parse(row.record)), record);
  }

  private assertRegistered(record: ManagedWorktree): void {
    if (!this.stillRegistered(record))
      throw new HiveError(
        "WORKTREE_IDENTITY",
        serverText("error.worktree.mismatch", { path: record.path }),
      );
  }

  setAutoCleanup(roomId: string, enabled: boolean): void {
    this.options.database
      .connection()
      .prepare(
        "INSERT INTO managed_worktree_preferences (room_id, auto_cleanup) VALUES (?, ?) ON CONFLICT(room_id) DO UPDATE SET auto_cleanup = excluded.auto_cleanup",
      )
      .run(roomId, enabled ? 1 : 0);
    this.pruneCleanupBatches([], roomId);
    for (const batch of this.roomBatches(roomId)) {
      if (enabled && batch.state === "available") {
        batch.automatic = true;
        batch.state = "queued";
        this.saveBatch(batch);
      } else if (!enabled && batch.automatic && batch.state === "queued") {
        batch.automatic = false;
        batch.state = "available";
        this.saveBatch(batch);
      }
    }
  }

  cleanupBatch(id: string): WorktreeCleanupBatch | undefined {
    const row = this.options.database
      .connection()
      .prepare("SELECT record FROM managed_worktree_cleanup WHERE id = ?")
      .get(id) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as WorktreeCleanupBatch) : undefined;
  }

  roomBatches(roomId: string, statuses?: WorktreeStatus[]): WorktreeCleanupBatch[] {
    const batches = (
      this.options.database
        .connection()
        .prepare("SELECT record FROM managed_worktree_cleanup ORDER BY rowid DESC")
        .all() as Array<{ record: string }>
    )
      .map((row) => JSON.parse(row.record) as WorktreeCleanupBatch)
      .filter(
        (batch) => batch.roomId === roomId && !["completed", "expired"].includes(batch.state),
      );
    if (!statuses) return batches;
    const current = new Map(statuses.map((item) => [item.worktree.id, item]));
    return batches
      .filter((batch) => batch.state === "available")
      .map((batch) => ({
        ...batch,
        items: batch.items.filter((item) => {
          const status = current.get(item.id);
          return (
            status?.worktree.checkoutMarked &&
            status.removable &&
            status.headCommit === item.headCommit
          );
        }),
      }))
      .filter((batch) => batch.items.length > 0);
  }

  private pruneCleanupBatches(
    statuses: WorktreeStatus[] = [],
    roomId?: string,
    ineligible?: ReadonlySet<string>,
  ): void {
    const records = new Set(
      this.allRecords()
        .filter((item) => item.checkoutMarked)
        .map((item) => item.id),
    );
    const current = new Map(statuses.map((item) => [item.worktree.id, item]));
    const rows = this.options.database
      .connection()
      .prepare("SELECT record FROM managed_worktree_cleanup")
      .all() as Array<{ record: string }>;
    for (const row of rows) {
      const batch = JSON.parse(row.record) as WorktreeCleanupBatch;
      if (batch.state !== "available" || (roomId !== undefined && batch.roomId !== roomId))
        continue;
      const removed: WorktreeCleanupBatch["items"] = [];
      const items = batch.items.filter((item) => {
        const tip = current.get(item.id)?.headCommit;
        if (records.has(item.id) && !ineligible?.has(item.id) && (!tip || tip === item.headCommit))
          return true;
        removed.push(item);
        return false;
      });
      if (!removed.length) continue;
      // 按钮按批次编号提交。确认不安全的目录要从原批次移出，不能只改顶栏数字；
      // 以后即使在同一提交上恢复干净，也须另发新批次，旧按钮不能清理它。
      this.options.database.connection().transaction(() => {
        batch.items = items;
        if (!items.length) batch.state = "expired";
        this.saveBatch(batch);
        for (const item of removed) this.forgetNotice(item);
      })();
      this.options.onCleanup?.(batch);
    }
  }

  /** 删房会撤销批次。迟到的执行结果不能把它重新写回同名新房间。 */
  private saveBatch(batch: WorktreeCleanupBatch): boolean {
    return (
      this.options.database
        .connection()
        .prepare("UPDATE managed_worktree_cleanup SET record = ? WHERE id = ?")
        .run(JSON.stringify(batch), batch.id).changes === 1
    );
  }

  /** 撤掉「这个提交已经处理过」的记号，下次扫描可以重新分组。 */
  private forgetNotice(item: { id: string; headCommit: string }): void {
    this.options.database
      .connection()
      .prepare("DELETE FROM managed_worktree_notices WHERE worktree_id = ? AND head_commit = ?")
      .run(item.id, item.headCommit);
  }

  /** 批次里还要继续处理的项：没有结果的，和已经报告过保留、仍在重试的。 */
  private unfinished(batch: WorktreeCleanupBatch): WorktreeCleanupBatch["items"] {
    const results = new Map(batch.results?.map((result) => [result.path, result.removed]));
    return batch.items.filter(
      (item) => !results.has(item.path) || (item.retained && !results.get(item.path)),
    );
  }

  /**
   * 先把有结果的项作为一个已完成批次报出去，其余留在原批次继续处理。
   * 原批次的编号不能换：续清凭据和已发出的清理卡片认的都是它。
   */
  private reportFinished(batch: WorktreeCleanupBatch): void {
    const results = batch.results ?? [];
    if (!results.length) return;
    const paths = new Set(results.map((result) => result.path));
    const finished: WorktreeCleanupBatch = {
      ...batch,
      id: randomUUID(),
      state: "completed",
      items: batch.items.filter((item) => paths.has(item.path)),
      results,
    };
    batch.items = this.unfinished(batch);
    batch.results = [];
    for (const item of batch.items) this.heldScans.delete(`${batch.id}\0${item.id}`);
    const saved = this.options.database.connection().transaction(() => {
      // 房间已删除、批次已撤销时不再补一条通知
      if (!this.saveBatch(batch)) return false;
      this.options.database
        .connection()
        .prepare("INSERT INTO managed_worktree_cleanup (id, record) VALUES (?, ?)")
        .run(finished.id, JSON.stringify(finished));
      return true;
    })();
    if (saved) this.options.onCleanup?.(finished);
  }

  /** 关掉自动清理时，续清到一半的留在原批次，还没动过的退回去，下次扫描改为可手动清理。 */
  private releaseReady(batch: WorktreeCleanupBatch): void {
    const resuming = new Set(
      this.allRecords()
        .filter((record) => record.pendingRemoval?.batchId === batch.id)
        .map((record) => record.id),
    );
    const ready = batch.items.filter((item) => !resuming.has(item.id));
    if (!resuming.size || !ready.length) return;
    this.options.database.connection().transaction(() => {
      batch.items = batch.items.filter((item) => resuming.has(item.id));
      if (this.saveBatch(batch)) for (const item of ready) this.forgetNotice(item);
    })();
  }

  requestCleanup(id: string, ownerName: string): boolean {
    let batch = this.cleanupBatch(id);
    if (!batch || batch.ownerName !== ownerName || ["completed", "expired"].includes(batch.state))
      return false;
    if (batch.state !== "available") return true;
    this.pruneCleanupBatches([], batch.roomId);
    batch = this.cleanupBatch(id);
    if (!batch || batch.state !== "available") return false;
    batch.state = "queued";
    this.saveBatch(batch);
    return true;
  }

  scan(): Promise<void> {
    if (this.closed || this.options.readOnly) return Promise.resolve();
    if (this.scanning) return this.scanning;
    this.scanning = this.scanInner().finally(() => {
      this.scanning = undefined;
    });
    return this.scanning;
  }

  /**
   * 轻量查询房间当前可清理批次（仅读 SQLite，不跑 git）：
   * 供切房、回前台与兜底轮询更新顶栏提醒；批次增删仍由后台 scan() 与 remove() 维护，
   * 实际执行清理前 remove() 会再次在写锁内校验磁盘状态与 expectedCommit。
   */
  roomCleanupNotice(roomId: string): {
    autoCleanup: boolean;
    cleanupBatch: { id: string; count: number } | null;
  } {
    const cleanableIds = new Set(
      this.allRecords()
        .filter(
          (record) =>
            record.roomId === roomId &&
            record.checkoutMarked &&
            !this.writes.has(record.id) &&
            !this.dependencyJobs.has(record.id) &&
            this.options.activeInvocations(record).length === 0,
        )
        .map((record) => record.id),
    );
    const batch = this.roomBatches(roomId)
      .filter((item) => item.state === "available")
      .map((item) => ({
        ...item,
        items: item.items.filter((entry) => cleanableIds.has(entry.id)),
      }))
      .find((item) => item.items.length > 0);
    return {
      autoCleanup: this.autoCleanup(roomId),
      cleanupBatch: batch ? { id: batch.id, count: batch.items.length } : null,
    };
  }

  private async buildSnapshot(repository: Repository): Promise<RepositorySnapshot> {
    // 一次读出所有分支的提交和所有 checkout：用来判断缓存是否还对得上，也省掉每条任务线各自的 rev-parse、worktree list
    const [tips, listed, kept, access] = await Promise.all([
      readRefs(repository.repo, ["refs/heads/", targetRefs(repository.target)[0]!.ref]),
      checkouts(repository.repo),
      protectedBranches(repository.repo, repository.target),
      this.checkoutAccess(repository),
    ]);
    return { repository, checkouts: listed, tips, protected: kept, access };
  }

  /**
   * 只在确认后台没有动作时省掉逐目录检查。读取失败时保留原登记和批次，下轮重试。
   * 快照不全、换分支、分离 HEAD、清理中断等仍走完整的 status。
   */
  private async skipFileCheck(
    record: ManagedWorktree,
    snapshot: RepositorySnapshot,
    checkout: Checkout | undefined,
  ): Promise<"ineligible" | "retry" | undefined> {
    if (record.phase !== "ready" || record.pendingRemoval) return;
    // 缺席或被 Git 明确锁定的目录不能通知合入或清理。不能据此核销登记。
    if (!checkout || checkout.locked) return "ineligible";
    const tip = snapshot.tips.get(`refs/heads/${record.branch}`);
    const targets = targetsFrom(snapshot.tips, record.target);
    if (
      checkout.branch !== record.branch ||
      record.repo !== snapshot.repository.repo ||
      record.commonDir !== snapshot.repository.commonDir ||
      record.target !== snapshot.repository.target ||
      !tip ||
      !targets.some((item) => item.name === record.target)
    )
      return;
    // 未合入时文件变化不影响后台动作。与手动列表一样，远端或本机主分支都能证明合入。
    const result = await this.merged(record, tip, targets).catch(() => undefined);
    if (!result) return "retry";
    if (!result.status.merged) return "ineligible";
  }

  private async scanInner(): Promise<void> {
    const statuses: InspectedStatus[] = [];
    const ineligible = new Set<string>();
    const recordsByRepo = new Map<string, ManagedWorktree[]>();
    for (const record of this.allRecords()) {
      let bucket = recordsByRepo.get(record.repo);
      if (!bucket) recordsByRepo.set(record.repo, (bucket = []));
      bucket.push(record);
    }
    let slice = performance.now();
    for (const [repoPath, repoRecords] of recordsByRepo) {
      if (this.closed) return;
      let snapshot: RepositorySnapshot | undefined;
      try {
        const repository = await worktreeRepository(repoPath);
        snapshot = { ...(await this.buildSnapshot(repository)), background: true };
      } catch {
        // 仓库不可用时退回逐条 status() 产出原始错误
      }
      const byPath = new Map(snapshot?.checkouts.map((item) => [item.path, item]));
      for (const record of repoRecords) {
        if (performance.now() - slice >= SCAN_SLICE_MS) {
          await delay(SCAN_PAUSE_MS);
          slice = performance.now();
        }
        if (this.closed) return;
        const skip =
          snapshot && (await this.skipFileCheck(record, snapshot, byPath.get(record.path)));
        if (skip) {
          if (skip === "ineligible") ineligible.add(record.id);
          continue;
        }
        // 即使提交号未变，合入候选也必须重新核对本地文件，不使用列表的状态缓存。
        const status = await this.status(
          record,
          snapshot?.repository.target ?? record.target,
          snapshot,
        );
        // 已确认被替换的实例不能保留旧清理入口。临时读失败则等下轮复查。
        if (
          status.branchSwitched ||
          status[cleanupIssue] === "replaced" ||
          (!status.error && !cleanAndMerged(status))
        )
          ineligible.add(record.id);
        if (
          (status.missing || status.error) &&
          record.pendingRemoval &&
          !this.writes.has(record.id)
        ) {
          if (await this.reconcileRemoval(record)) continue;
        }
        statuses.push(status);
        // 被换了分支的目录：不清理，只在白板上提示房主
        if (status.branchSwitched) this.markSwitched(record, status.branchSwitched.current);
        if (
          status.merged &&
          status.headCommit &&
          status.headCommit !== record.baseCommit &&
          !status.error
        )
          this.options.onMerged?.(record, status.headCommit, !status.dirty && !status.untracked);
      }
    }
    this.pruneCleanupBatches(statuses, undefined, ineligible);
    // Git 扫描可能跨过一次开关切换或删房。等所有候选都查完，再按当前登记和设置一起分组。
    // 旧版没有登记工作树标记。只接受房主在面板中对当前实例的确认，不能经扫描生成新的批次。
    const candidates = statuses.filter(
      (status) => status.worktree.checkoutMarked && status.removable && status.headCommit,
    );
    const paths = candidates.length
      ? await this.workspacePaths()
      : new Map<string, WorkspaceRoute>();
    const groups = new Map<string, WorktreeCleanupBatch>();
    const interrupted: ManagedWorktree[] = [];
    for (const status of candidates) {
      const record = status.worktree;
      if (!status.headCommit || !this.stillRegistered(record) || this.writes.has(record.id))
        continue;
      if (record.phase !== "ready") {
        if (
          record.pendingRemoval &&
          this.canAutoRemove(record, status.headCommit, status[checkoutGitDir], paths)
        )
          interrupted.push(record);
        continue;
      }
      const notice = this.options.database
        .connection()
        .prepare("SELECT head_commit FROM managed_worktree_notices WHERE worktree_id = ?")
        .get(record.id) as { head_commit: string } | undefined;
      if (notice?.head_commit === status.headCommit) continue;
      const key = `${record.roomId}\0${record.ownerName}`;
      const automatic = this.autoCleanup(record.roomId);
      if (
        automatic &&
        !this.canAutoRemove(record, status.headCommit, status[checkoutGitDir], paths)
      )
        continue;
      const batch = groups.get(key) ?? {
        id: randomUUID(),
        roomId: record.roomId,
        ownerName: record.ownerName,
        automatic,
        state: automatic ? ("queued" as const) : ("available" as const),
        items: [],
      };
      batch.items.push({
        id: record.id,
        repo: record.repo,
        path: record.path,
        branch: record.branch,
        headCommit: status.headCommit,
      });
      groups.set(key, batch);
    }
    for (const batch of groups.values()) {
      if (this.closed) return;
      this.options.database.connection().transaction(() => {
        this.options.database
          .connection()
          .prepare("INSERT INTO managed_worktree_cleanup (id, record) VALUES (?, ?)")
          .run(batch.id, JSON.stringify(batch));
        const statement = this.options.database
          .connection()
          .prepare(
            "INSERT INTO managed_worktree_notices (worktree_id, head_commit) VALUES (?, ?) ON CONFLICT(worktree_id) DO UPDATE SET head_commit = excluded.head_commit",
          );
        for (const item of batch.items) statement.run(item.id, item.headCommit);
      })();
      if (!batch.automatic) this.options.onCleanup?.(batch);
    }
    const busy = (record: ManagedWorktree) =>
      this.writes.has(record.id) ||
      this.dependencyJobs.has(record.id) ||
      this.options.activeInvocations(record).length > 0;
    const resumeErrors = new Map<string, string | undefined>();
    // 本轮因占用、开关或 Git 锁未能续清的项目仍由续清逻辑接管，原批次不能再次删除。值是没清掉的原因，空的表示只是被占用。
    const recovering = new Map<string, { batchId: string; reason: string }>();
    for (const record of interrupted) {
      if (this.closed) return;
      const batch = this.pendingBatch(record);
      const reason = await this.resumeRemoval(record);
      resumeErrors.set(record.id, reason);
      const { headCommit } = record.pendingRemoval!;
      const current = this.records(record.repo).find((item) => item.id === record.id);
      if (current?.phase !== "ready") continue;
      // 缺的文件补齐了才停下的，登记已经恢复成没清理过的样子。这一轮不再试，下次照常清理
      if (batch)
        recovering.set(record.id, {
          batchId: batch.id,
          reason: busy(current) ? "" : (reason ?? ""),
        });
      else this.forgetNotice({ id: record.id, headCommit });
    }
    const statusById = new Map(statuses.map((status) => [status.worktree.id, status]));
    const mismatched = new Map(
      statuses
        .filter((status) => status[cleanupIssue] === "replaced")
        .map((status) => [status.worktree.id, status]),
    );
    for (const record of this.allRecords()) {
      const batch = this.pendingBatch(record);
      if (!batch) continue;
      // 重建或缺少标记的目录不能续删，报告本项无法核实，避免其他完成项一直等不到回执。
      const status = mismatched.get(record.id);
      if (
        status?.error &&
        !status.activeInvocationIds.length &&
        !this.writes.has(record.id) &&
        !this.dependencyJobs.has(record.id) &&
        isDeepStrictEqual(status.worktree, record)
      ) {
        batch.results ??= [];
        batch.results.push({ path: record.path, removed: false, error: status.error });
        this.options.database.connection().transaction(() => {
          // 已向原批次报告保留，不能在后续扫描中按旧凭据静默重试。
          delete record.pendingRemoval;
          record.phase = "error";
          this.invalidate(record.id);
          this.save(record);
          this.saveBatch(batch);
        })();
      } else {
        recovering.set(record.id, {
          batchId: batch.id,
          reason: busy(record)
            ? ""
            : (resumeErrors.get(record.id) ??
              statusById.get(record.id)?.error ??
              zhText(
                // 自动清理关着时不会续清，说明是上次没清完、要去面板处理
                serverText(
                  this.autoCleanup(record.roomId)
                    ? "error.worktree.unsafe"
                    : "error.worktree.unfinished",
                  { path: record.path },
                ),
              )),
        });
      }
    }
    const pending = this.options.database
      .connection()
      .prepare(
        "SELECT id FROM managed_worktree_cleanup WHERE json_extract(record, '$.state') IN ('queued', 'running')",
      )
      .all() as Array<{ id: string }>;
    batches: for (const row of pending) {
      if (this.closed) return;
      const batch = this.cleanupBatch(row.id);
      if (!batch || !["queued", "running"].includes(batch.state)) continue;
      batch.state = "running";
      this.saveBatch(batch);
      batch.results ??= [];
      const held: Array<{ item: WorktreeCleanupBatch["items"][number]; reason: string }> = [];
      for (const item of batch.items) {
        const recovery = recovering.get(item.id);
        if (recovery?.batchId === batch.id) held.push({ item, reason: recovery.reason });
      }
      for (const item of batch.items) {
        if (this.closed) return;
        if (recovering.get(item.id)?.batchId === batch.id) continue;
        if (batch.results.some((result) => result.path === item.path)) continue;
        if (batch.automatic && !this.autoCleanup(batch.roomId)) {
          if (held.length) break;
          this.reportFinished(batch);
          batch.automatic = false;
          batch.state = "available";
          this.saveBatch(batch);
          break;
        }
        try {
          const result = await this.remove(item.repo, {
            path: item.path,
            expectedCommit: item.headCommit,
            expected: { id: item.id, roomId: batch.roomId, branch: item.branch },
            batchId: batch.id,
            automatic: batch.automatic,
          });
          batch.results.push(successfulRemoval(item.path, result));
          this.heldScans.delete(`${batch.id}\0${item.id}`);
        } catch (error) {
          if (!this.cleanupBatch(batch.id)) continue batches;
          // 重启后同一批里可能既有续清项又有尚未开始的项。临时占用或 Git 读取失败时，
          // 仍留在原批次重查，避免把同一次自动清理拆成多次通知。手动请求不自动重发。
          const interrupted = this.records(item.repo).find((record) => record.id === item.id);
          const reason = error instanceof Error ? error.message : String(error);
          if (
            error instanceof CleanupDeferred ||
            (batch.automatic && error instanceof CheckoutUnavailable) ||
            (batch.automatic && interrupted?.pendingRemoval?.batchId === batch.id) ||
            // Git 或文件系统读取失败、主分支正被占用，多半下一轮就好。目录还没动过，先不拆批。
            (batch.automatic &&
              interrupted?.phase === "ready" &&
              (error instanceof CleanupUncertain ||
                error instanceof TargetUnavailable ||
                error instanceof RemovalInterrupted ||
                (error instanceof HiveError && UNCERTAIN_CODES.has(error.code))))
          ) {
            held.push({ item, reason });
            continue;
          }
          if (batch.automatic && item.retained) {
            // 等待期间有了新提交、换了工作区等变化。先撤下，下次符合条件时重新处理，不为它单独通知。
            this.forgetNotice(item);
            this.heldScans.delete(`${batch.id}\0${item.id}`);
            batch.items = batch.items.filter((entry) => entry !== item);
            if (!this.saveBatch(batch)) continue batches;
            continue;
          }
          if (
            batch.automatic &&
            interrupted?.roomId === batch.roomId &&
            interrupted.branch === item.branch &&
            interrupted.phase === "ready"
          ) {
            // 清理前发生其他变化。下次符合条件时按房间当时的设置重新处理。
            this.forgetNotice(item);
          }
          batch.results.push({ path: item.path, removed: false, error: reason });
        }
        if (!this.saveBatch(batch)) continue batches;
      }
      if (batch.state === "available") continue;
      if (held.length && batch.automatic && !this.autoCleanup(batch.roomId)) {
        // 关掉自动清理后，剩下的可能一直等下去，已经清掉的先报出去
        this.reportFinished(batch);
        this.releaseReady(batch);
        continue;
      }
      const finished = batch.results.length > 0;
      let waiting = false;
      const stuck: typeof held = [];
      for (const { item, reason } of held) {
        // 只是被占用的、报告过保留的，自己不用再报。没有别的结果等着它时可以一直重试，不打扰人。
        const quiet = item.retained || !reason;
        if (quiet && !finished) continue;
        const key = `${batch.id}\0${item.id}`;
        const scans = (this.heldScans.get(key) ?? 0) + 1;
        this.heldScans.set(key, scans);
        if (scans < HELD_SCANS) waiting = true;
        else if (!quiet) stuck.push({ item, reason });
      }
      if (waiting) continue;
      // 到要通知时才记下保留。提前写进结果的话，后来清掉了也会被当成保留。
      for (const { item, reason } of stuck) {
        item.retained = true;
        batch.results.push({ path: item.path, removed: false, error: reason });
      }
      if (!batch.results.length) {
        if (batch.items.length) continue;
        batch.state = "expired";
        this.saveBatch(batch);
        continue;
      }
      if (batch.automatic && this.unfinished(batch).length) {
        this.reportFinished(batch);
        continue;
      }
      batch.state = "completed";
      this.saveBatch(batch);
      this.options.onCleanup?.(batch);
    }
  }

  /**
   * Git 已移除目录、释放登记前服务退出。只核销登记，绝不重发删除命令。
   * 手动保留分支时即便自动清理关闭也要收尾，不能把保留的分支当作目录损坏。
   */
  private async reconcileRemoval(record: ManagedWorktree): Promise<boolean> {
    const pending = record.pendingRemoval;
    if (!pending || !interruptedRemoval(record, pending.headCommit)) return false;
    return this.serial(record.repo, "reconcile", async () => {
      if (!this.stillRegistered(record)) return false;
      let branchDeleted: boolean;
      try {
        if (!(await pathMissing(record.path))) return false;
        const repository = await worktreeRepository(record.repo);
        if (
          repository.repo !== record.repo ||
          repository.commonDir !== record.commonDir ||
          repository.target !== record.target
        )
          return false;
        const listed = await checkouts(record.repo);
        if (
          listed.some(
            (entry) =>
              entry.path === record.path ||
              (entry.branch && foldName(entry.branch) === foldName(record.branch)),
          )
        )
          return false;
        const state = await removalBranchState(
          record.repo,
          record.branch,
          pending.headCommit,
          worktreeGit,
        );
        if (state === "unknown") return false;
        branchDeleted = state === "absent";
        if (!(await pathMissing(record.path))) return false;
      } catch {
        // 无法核实实际状态，保留原登记，等后续扫描再处理。
        return false;
      }
      if (
        this.closed ||
        !this.stillRegistered(record) ||
        this.dependencyJobs.has(record.id) ||
        this.options.activeInvocations(record).length
      )
        return false;
      this.finishRemoval(record, false, {
        removed: true,
        branchDeleted,
        ...(pending.deleteBranch && !branchDeleted
          ? {
              branchError: zhText(
                serverText("error.worktree.branchRetained", { branch: record.branch }),
              ),
            }
          : {}),
      });
      return true;
    });
  }

  /** 续清同样受当前开关、工作区和占用限制，只继续原登记和原提交上的清理（#4274）。没清掉时返回原因。 */
  private async resumeRemoval(record: ManagedWorktree): Promise<string | undefined> {
    const pending = record.pendingRemoval;
    if (!pending || !this.stillRegistered(record)) return;
    try {
      await this.remove(record.repo, {
        path: record.path,
        expected: record,
        expectedCommit: pending.headCommit,
        deleteBranch: pending.deleteBranch,
        automatic: true,
        resume: true,
      });
      this.options.audit?.(zhText(serverText("worktree.removalResumed", { path: record.path })), {
        roomId: record.roomId,
        agentName: record.agentName,
        worktreeId: record.id,
      });
    } catch (error) {
      // 扫描期间已被别的清理删掉的，不用再提
      if (error instanceof HiveError && error.code === "WORKTREE_UNREGISTERED") return;
      const reason = error instanceof Error ? error.message : String(error);
      // 每次扫描都会重试，同样的原因只记一次
      if (this.resumeFailures.get(record.id) === reason) return reason;
      this.resumeFailures.set(record.id, reason);
      this.options.audit?.(
        zhText(
          serverText("worktree.removalResumeFailed", {
            path: record.path,
            reason,
          }),
        ),
        { roomId: record.roomId, agentName: record.agentName, worktreeId: record.id },
      );
      return reason;
    }
  }

  dependencies(id: string): WorktreeDependencies | undefined {
    const row = this.options.database
      .connection()
      .prepare("SELECT record FROM managed_worktree_dependencies WHERE worktree_id = ?")
      .get(id) as { record: string } | undefined;
    return row ? worktreeDependenciesSchema.parse(JSON.parse(row.record)) : undefined;
  }

  private saveDependencies(id: string, record: WorktreeDependencies): void {
    this.options.database
      .connection()
      .prepare(
        "INSERT INTO managed_worktree_dependencies (worktree_id, record) VALUES (?, ?) ON CONFLICT(worktree_id) DO UPDATE SET record = excluded.record",
      )
      .run(id, JSON.stringify(record));
  }

  /**
   * 建好（或复用）任务线后准备依赖，不占仓库写锁。最多等 waitMs，没装完就返回「准备中」，
   * 后台接着装，结果之后在 hive_worktree_list 里看。
   */
  private async prepareDependenciesFor(
    record: ManagedWorktree,
  ): Promise<WorktreeDependencies | undefined> {
    const settings = this.options.dependencies;
    if (!settings || this.options.readOnly) return undefined;
    let job = this.dependencyJobs.get(record.id);
    if (!job) {
      const known = this.dependencies(record.id);
      // 复用的目录准备过就不再重来（Agent 之后自己改依赖、重装都由它决定）
      if (known) return known;
      job = this.startDependencies(record, settings);
    }
    // Codex 的 MCP 工具默认 60 秒超时，留出建目录的时间
    const waitMs = settings.waitMs ?? 30_000;
    let timer: NodeJS.Timeout | undefined;
    const finished = await Promise.race([
      job,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), waitMs);
      }),
    ]).finally(() => clearTimeout(timer));
    return finished ?? this.dependencies(record.id);
  }

  private startDependencies(
    record: ManagedWorktree,
    settings: DependencySettings,
  ): Promise<WorktreeDependencies> {
    const startedAt = new Date();
    const job = (async () => {
      const plan = await dependencyPlan(record.path).catch(() => undefined);
      const command = plan ? planCommand(plan) : undefined;
      this.saveDependencies(record.id, {
        state: "preparing",
        ...(plan ? { manager: plan.manager, command } : {}),
        startedAt: startedAt.toISOString(),
        message: zhText(
          serverText("worktree.deps.preparing", { command: command ?? "node_modules" }),
        ),
      });
      this.invalidate(record.id);
      await this.installSlot(settings.concurrency ?? 3);
      let outcome: DependencyOutcome;
      try {
        outcome = await (settings.prepare ?? prepareDependencies)({
          worktree: record.path,
          primary: record.repo,
          packageDirs: await this.packageDirs(record),
          signal: this.stopInstalls.signal,
          ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
        });
      } catch (error) {
        outcome = {
          state: "failed",
          reason: "error",
          output: error instanceof Error ? error.message : String(error),
        };
      } finally {
        this.installing--;
        this.installQueue.shift()?.();
      }
      const finishedAt = new Date();
      const result: WorktreeDependencies = {
        state: outcome.state,
        ...(outcome.manager ? { manager: outcome.manager } : {}),
        ...(outcome.command ? { command: outcome.command } : {}),
        ...(outcome.output ? { output: outcome.output } : {}),
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        message: zhText(dependencyMessage(outcome, finishedAt.getTime() - startedAt.getTime())),
      };
      // 装的过程中任务线被清理、或 Server 在关：不再写回
      if (!this.closed && this.records(record.repo).some((item) => item.id === record.id))
        this.saveDependencies(record.id, result);
      this.invalidate(record.id);
      return result;
    })().finally(() => this.dependencyJobs.delete(record.id));
    this.dependencyJobs.set(record.id, job);
    return job;
  }

  private installSlot(limit: number): Promise<void> {
    if (this.installing < limit) {
      this.installing++;
      return Promise.resolve();
    }
    return new Promise((resolve) =>
      this.installQueue.push(() => {
        this.installing++;
        resolve();
      }),
    );
  }

  /** 仓库里登记的 package.json 所在目录：monorepo 的每个包各有一份 node_modules */
  private async packageDirs(record: ManagedWorktree): Promise<string[]> {
    const files = (await git(record.path, ["ls-files", "-z", "--", "*package.json"]))
      .split("\0")
      .filter(
        (file) =>
          path.posix.basename(file) === "package.json" && !file.split("/").includes("node_modules"),
      );
    return [
      ...new Set(
        files.map((file) => path.posix.dirname(file)).map((dir) => (dir === "." ? "" : dir)),
      ),
    ];
  }

  private assertWritable(): void {
    if (this.options.readOnly)
      throw new HiveError("SANDBOX_DISABLED", serverText("error.sandbox.disabled"));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopInstalls.abort();
    await this.scanning;
  }

  /**
   * 房间要被彻底删除：它登记的任务目录交给谁（目录、分支和代码都不动）。同一个仓库还有别的房间在用
   * （没归档、设了工作区）就把登记转过去，那边的「管理任务目录」和清理流程接着管；没有就解除登记，
   * 目录留在原处，要清理自己用 git worktree remove。candidates 按优先顺序给；返回任务目录 ID → 转去的房间
   */
  async roomHandoff(
    roomId: string,
    candidates: Array<{ id: string; workspace: string }>,
  ): Promise<Map<string, string | undefined>> {
    const records = this.allRecords().filter((record) => record.roomId === roomId);
    const plan = new Map<string, string | undefined>();
    if (!records.length) return plan;
    const repos = new Map<string, Promise<string | undefined>>();
    const repoOf = (workspace: string) => {
      let pending = repos.get(workspace);
      if (!pending) {
        pending = worktreeRepository(workspace).then(
          (repository) => repository.repo,
          () => undefined,
        );
        repos.set(workspace, pending);
      }
      return pending;
    };
    for (const record of records) {
      let target: string | undefined;
      for (const candidate of candidates) {
        if (candidate.id === roomId) continue;
        if ((await repoOf(candidate.workspace)) === record.repo) {
          target = candidate.id;
          break;
        }
      }
      plan.set(record.id, target);
    }
    return plan;
  }

  /**
   * 在删除房间的事务里调：按 roomHandoff 的结果转登记或解除登记；这个房间的聚焦、清理批次、
   * 调用绑定和清理记录一起删掉。转过去的不带这个房间的调用，提醒记录也清掉，下次扫描在新房间里重新提醒清理
   */
  releaseRoom(
    roomId: string,
    plan: Map<string, string | undefined>,
  ): { moved: number; released: number } {
    const db = this.options.database.connection();
    const roomInvocations = new Set(
      (
        db.prepare("SELECT id FROM invocations WHERE room_id = ?").all(roomId) as Array<{
          id: string;
        }>
      ).map((row) => row.id),
    );
    let moved = 0;
    let released = 0;
    for (const record of this.allRecords()) {
      if (record.roomId !== roomId) continue;
      this.invalidate(record.id);
      db.prepare("DELETE FROM managed_worktree_notices WHERE worktree_id = ?").run(record.id);
      const target = plan.get(record.id);
      if (target) {
        delete record.pendingRemoval;
        // 正在进行的清理认不出这条登记，会自己停下
        if (record.clearing) record.phase = record.clearing;
        delete record.clearing;
        this.save({
          ...record,
          roomId: target,
          invocationIds: record.invocationIds.filter((id) => !roomInvocations.has(id)),
        });
        moved += 1;
        continue;
      }
      for (const table of [
        "managed_worktree_dependencies",
        "managed_worktree_bindings",
        "managed_worktree_focus",
        "managed_worktree_session_focus",
      ])
        db.prepare(`DELETE FROM ${table} WHERE worktree_id = ?`).run(record.id);
      db.prepare("DELETE FROM managed_worktrees WHERE id = ?").run(record.id);
      released += 1;
    }
    db.prepare("DELETE FROM managed_worktree_focus WHERE room_id = ?").run(roomId);
    db.prepare("DELETE FROM managed_worktree_session_focus WHERE room_id = ?").run(roomId);
    db.prepare(
      "DELETE FROM managed_worktree_bindings WHERE invocation_id IN (SELECT id FROM invocations WHERE room_id = ?)",
    ).run(roomId);
    db.prepare(
      "DELETE FROM managed_worktree_cleanup WHERE json_extract(record, '$.roomId') = ?",
    ).run(roomId);
    db.prepare(
      "DELETE FROM managed_worktree_removals WHERE json_extract(record, '$.roomId') = ?",
    ).run(roomId);
    return { moved, released };
  }

  records(repo: string): ManagedWorktree[] {
    const rows = this.options.database
      .connection()
      .prepare("SELECT record FROM managed_worktrees WHERE repo = ? ORDER BY rowid")
      .all(repo) as Array<{ record: string }>;
    return rows.map((row) => managedWorktreeSchema.parse(JSON.parse(row.record)));
  }

  private save(record: ManagedWorktree): void {
    this.options.database
      .connection()
      .prepare("UPDATE managed_worktrees SET record = ? WHERE id = ?")
      .run(JSON.stringify(record), record.id);
  }

  private focus(record: ManagedWorktree, sessionScope?: string): void {
    const scope = sessionScope && sessionScope !== "main" ? sessionScope : undefined;
    if (scope) {
      this.options.database
        .connection()
        .prepare(
          `INSERT INTO managed_worktree_session_focus (room_id, agent_name, session_scope, worktree_id) VALUES (?, ?, ?, ?)
           ON CONFLICT(room_id, agent_name, session_scope) DO UPDATE SET worktree_id = excluded.worktree_id`,
        )
        .run(record.roomId, record.agentName, scope, record.id);
      return;
    }
    this.options.database
      .connection()
      .prepare(
        `INSERT INTO managed_worktree_focus (room_id, agent_name, worktree_id) VALUES (?, ?, ?)
         ON CONFLICT(room_id, agent_name) DO UPDATE SET worktree_id = excluded.worktree_id`,
      )
      .run(record.roomId, record.agentName, record.id);
  }

  /**
   * 不再把这个 Agent 的新任务默认放进这个目录。写一条审计日志（谁、哪个目录、为什么），
   * 返回给 Bridge 的说明会写进这次开工的提示和任务卡片。
   */
  private dropFocus(
    actor: Participant,
    record: ManagedWorktree,
    reason: string,
    sessionScope?: string,
  ): FocusDropped {
    const scope = sessionScope && sessionScope !== "main" ? sessionScope : undefined;
    if (scope) {
      this.options.database
        .connection()
        .prepare(
          "DELETE FROM managed_worktree_session_focus WHERE room_id = ? AND agent_name = ? AND session_scope = ? AND worktree_id = ?",
        )
        .run(actor.roomId, actor.username, scope, record.id);
    } else {
      this.options.database
        .connection()
        .prepare(
          "DELETE FROM managed_worktree_focus WHERE room_id = ? AND agent_name = ? AND worktree_id = ?",
        )
        .run(actor.roomId, actor.username, record.id);
    }
    this.options.audit?.(
      zhText(
        serverText("worktree.focusDropped", {
          agent: actor.username,
          path: record.path,
          reason,
        }),
      ),
      { roomId: actor.roomId, agentName: actor.username, worktreeId: record.id },
    );
    return {
      focusDropped: { worktreeId: record.id, path: record.path, branch: record.branch, reason },
    };
  }

  /** 白板上这条任务目录标成阻塞：写明登记的、现在的分支和房主能做的事。没变就不重写 */
  private markSwitched(record: ManagedWorktree, current: string): void {
    const author = this.options.database.findParticipant(record.roomId, record.agentName);
    if (!author) return;
    try {
      const board = this.options.database.upsertWhiteboardEntry(author, {
        key: `worktree:${record.id}`,
        slot: "blocked",
        summary: zhText(
          serverText("worktree.branchSwitched", {
            registered: record.branch,
            current,
            path: record.path,
          }),
        ).slice(0, 500),
        repo: path.basename(record.repo),
        branch: record.branch,
        claim: { repo: record.repo, branch: record.branch },
      });
      if (board.changed) this.options.onBoardChanged?.(record.roomId);
    } catch {
      // 白板只是提示；写不进去（比如别人占着这个 key）不影响任务目录本身的判断
    }
  }

  /** 恢复正常后白板上的这条回到进行中 */
  private markRegistered(record: ManagedWorktree): void {
    const author = this.options.database.findParticipant(record.roomId, record.agentName);
    if (!author) return;
    const board = this.options.database.upsertWhiteboardEntry(author, {
      key: `worktree:${record.id}`,
      slot: "in_progress",
      summary: zhText(
        serverText("worktree.created", { branch: record.branch, path: record.path }),
      ).slice(0, 500),
      repo: path.basename(record.repo),
      branch: record.branch,
      claim: { repo: record.repo, branch: record.branch },
    });
    if (board.changed) this.options.onBoardChanged?.(record.roomId);
  }

  private bind(record: ManagedWorktree, invocationIds: string[]): void {
    const statement = this.options.database.connection().prepare(
      `INSERT INTO managed_worktree_bindings (invocation_id, worktree_id) VALUES (?, ?)
       ON CONFLICT(invocation_id) DO UPDATE SET worktree_id = excluded.worktree_id`,
    );
    for (const id of invocationIds) statement.run(id, record.id);
  }

  private removedRecords(repo?: string): RemovedWorktree[] {
    return (
      this.options.database
        .connection()
        .prepare(
          "SELECT record FROM managed_worktree_removals WHERE (? IS NULL OR repo = ?) ORDER BY rowid DESC",
        )
        .all(repo ?? null, repo ?? null) as Array<{ record: string }>
    ).map((row) => ({ ...managedWorktreeSchema.parse(JSON.parse(row.record)), removed: true }));
  }

  confirmedRemoval(actor: Participant, invocationIds: string[]): RemovedWorktree | undefined {
    return this.removedRecords().find(
      (record) =>
        record.roomId === actor.roomId &&
        record.agentName === actor.username &&
        invocationIds.some((id) => record.invocationIds.includes(id)),
    );
  }

  private pendingBatch(record: ManagedWorktree): WorktreeCleanupBatch | undefined {
    const pending = record.pendingRemoval;
    if (!pending || pending.batchId === null || !interruptedRemoval(record, pending.headCommit))
      return;
    // 旧版没有记录批次号，只能在唯一匹配的执行中批次里补记。
    const candidates = pending.batchId
      ? [this.cleanupBatch(pending.batchId)]
      : this.roomBatches(record.roomId);
    const matches = candidates.filter(
      (batch) =>
        batch &&
        (batch.state === "running" || (pending.batchId && batch.state === "queued")) &&
        batch.roomId === record.roomId &&
        batch.ownerName === record.ownerName &&
        batch.items.some(
          (item) =>
            item.id === record.id &&
            item.repo === record.repo &&
            item.path === record.path &&
            item.branch === record.branch &&
            item.headCommit === pending.headCommit,
        ),
    );
    const batch = matches[0];
    if (matches.length !== 1 || !batch || batch.results?.some((item) => item.path === record.path))
      return;
    return batch;
  }

  private finishRemoval(
    record: ManagedWorktree,
    missing = false,
    result?: RemovalResult,
  ): RemovedWorktree {
    this.invalidate(record.id);
    this.options.database.connection().transaction(() => {
      // 与释放登记一起提交，重启后原批次不会把已删除的目录再次记成失败。
      const batch = this.pendingBatch(record);
      if (batch && (result || missing)) {
        batch.results ??= [];
        batch.results.push(
          successfulRemoval(record.path, result ?? { removed: true, branchDeleted: true }),
        );
        this.saveBatch(batch);
      }
      delete record.pendingRemoval;
      this.options.database
        .connection()
        .prepare("INSERT INTO managed_worktree_removals (id, repo, record) VALUES (?, ?, ?)")
        .run(record.id, record.repo, JSON.stringify(record));
      this.options.database
        .connection()
        .prepare("DELETE FROM managed_worktree_focus WHERE worktree_id = ?")
        .run(record.id);
      this.options.database
        .connection()
        .prepare("DELETE FROM managed_worktree_session_focus WHERE worktree_id = ?")
        .run(record.id);
      this.options.database
        .connection()
        .prepare("DELETE FROM managed_worktree_bindings WHERE worktree_id = ?")
        .run(record.id);
      this.options.database
        .connection()
        .prepare("DELETE FROM managed_worktree_dependencies WHERE worktree_id = ?")
        .run(record.id);
      this.options.database
        .connection()
        .prepare("DELETE FROM managed_worktrees WHERE id = ?")
        .run(record.id);
      const summary = zhText(
        serverText(missing ? "worktree.missingReleased" : "worktree.cleaned", {
          path: record.path,
        }),
      );
      this.options.database
        .connection()
        .prepare(
          // updated_at 是白板归档/清空的版本号：状态变了就得跟着变
          "UPDATE whiteboard_entries SET slot = 'milestone', summary = ?, updated_at = ? WHERE key = ? AND claim_repo = ? AND claim_branch = ?",
        )
        .run(
          summary,
          new Date().toISOString(),
          `worktree:${record.id}`,
          record.repo,
          record.branch,
        );
    })();
    this.options.onBoardChanged?.(record.roomId);
    this.pruneCleanupBatches();
    return { ...record, removed: true };
  }

  async runtimeWorkspace(
    workspace: string,
    actor: Participant,
    ownerName: string,
    invocationId: string,
  ): Promise<ManagedWorktree | RemovedWorktree | FocusDropped | undefined> {
    return (await this.runtimeWorkspaces(workspace, actor, [{ ownerName, invocationId }])).get(
      invocationId,
    );
  }

  /**
   * 给 Bridge 选或复核任务目录。整个请求（排队等仓库锁、里面所有 git）在 lookupDeadlineMs 内答不上来就报
   * WORKTREE_GIT_LIMIT（接口回 503），比 Bridge 自己的超时先到，它拿得到明确的原因、稍后再问。
   */
  async runtimeWorkspaces(
    workspace: string,
    actor: Participant,
    tasks: RuntimeTask[],
  ): Promise<Map<string, ManagedWorktree | RemovedWorktree | FocusDropped | undefined>> {
    const ms = this.options.lookupDeadlineMs ?? LOOKUP_DEADLINE_MS;
    const work = lookupDeadline.run({ at: performance.now() + ms, ms }, () =>
      this.selectRuntimeWorkspaces(workspace, actor, tasks),
    );
    return beforeLookupDeadline(work, ms);
  }

  private async selectRuntimeWorkspaces(
    workspace: string,
    actor: Participant,
    tasks: RuntimeTask[],
  ): Promise<Map<string, ManagedWorktree | RemovedWorktree | FocusDropped | undefined>> {
    const binding = this.options.database
      .connection()
      .prepare("SELECT worktree_id FROM managed_worktree_bindings WHERE invocation_id = ?");
    const mainFocus = this.options.database
      .connection()
      .prepare(
        "SELECT worktree_id FROM managed_worktree_focus WHERE room_id = ? AND agent_name = ?",
      );
    const sessionFocus = this.options.database
      .connection()
      .prepare(
        "SELECT worktree_id FROM managed_worktree_session_focus WHERE room_id = ? AND agent_name = ? AND session_scope = ?",
      );
    const focusFor = (scope?: string) =>
      scope && scope !== "main"
        ? (sessionFocus.get(actor.roomId, actor.username, scope) as
            { worktree_id: string } | undefined)
        : (mainFocus.get(actor.roomId, actor.username) as { worktree_id: string } | undefined);
    const selections = tasks.map((task) => {
      const bound = binding.get(task.invocationId) as { worktree_id: string } | undefined;
      return { ...task, bound, selected: bound ?? focusFor(task.sessionScope) };
    });
    const result = new Map<string, ManagedWorktree | RemovedWorktree | FocusDropped | undefined>(
      tasks.map((task) => [task.invocationId, undefined]),
    );
    if (
      !selections.some((task) => task.selected) &&
      !this.confirmedRemoval(
        actor,
        tasks.flatMap((task) => [
          task.invocationId,
          ...(task.ancestorIds ?? []),
          ...(task.earlierIds ?? []),
        ]),
      )
    )
      return result;
    const repository = await worktreeRepository(workspace);
    return this.serial(repository.repo, "runtimeWorkspaces", async () => {
      const records = new Map(this.records(repository.repo).map((record) => [record.id, record]));
      const removed = this.removedRecords(repository.repo);
      const occupants = new Map<ManagedWorktree, string[]>();
      // 只是沿用「上次用的任务目录」（没绑定、也不是接着上游的那条）选中的任务
      const viaFocus = new Set<string>();
      for (const task of selections) {
        const previous = removed.find(
          (record) =>
            record.agentName === actor.username &&
            record.roomId === actor.roomId &&
            [task.invocationId, ...(task.ancestorIds ?? [])].some((id) =>
              record.invocationIds.includes(id),
            ),
        );
        const inherited = previous
          ? (task.ancestorIds ?? [])
              .map((id) => {
                const bound = binding.get(id) as { worktree_id: string } | undefined;
                return bound ? records.get(bound.worktree_id) : undefined;
              })
              .find(
                (record) => record?.agentName === actor.username && record.roomId === actor.roomId,
              )
          : undefined;
        const record =
          (task.bound ? records.get(task.bound.worktree_id) : undefined) ??
          inherited ??
          previous ??
          (task.selected ? records.get(task.selected.worktree_id) : undefined);
        if (!record) {
          if (
            !task.bound &&
            task.selected &&
            removed.some(
              (item) =>
                item.id === task.selected!.worktree_id &&
                item.ownerName === task.ownerName &&
                item.agentName === actor.username &&
                item.roomId === actor.roomId,
            )
          )
            continue;
          if (task.selected)
            throw new HiveError(
              "WORKTREE_IDENTITY",
              serverText("error.worktree.mismatch", { path: task.selected.worktree_id }),
            );
          // 上一件活的目录已经合入清理，这是派来的新活：回默认目录开工，并告诉 Agent 那个目录不在了
          const earlier = removed.find(
            (item) =>
              item.agentName === actor.username &&
              item.roomId === actor.roomId &&
              (task.earlierIds ?? []).some((id) => item.invocationIds.includes(id)),
          );
          if (earlier)
            result.set(
              task.invocationId,
              this.dropFocus(
                actor,
                earlier,
                zhText(serverText("worktree.focusCleaned")),
                task.sessionScope,
              ),
            );
          continue;
        }
        if (
          record.ownerName !== task.ownerName ||
          record.agentName !== actor.username ||
          record.roomId !== actor.roomId
        ) {
          // 只是沿用「上次用的任务目录」，而那个目录是别人发起的那件活建的（房主常有几个名字：网页、桌面、飞书各一个，
          // 比如 rd 建的目录、rongding 发来新活）：这次不沿用、回默认目录开工并把原因带给 Agent，不让整条调用停下；
          // 目录本身没坏，不去掉这个默认选择，原来那位发起人之后的任务照常沿用（be86c9d8）
          if (
            !task.bound &&
            !inherited &&
            !previous &&
            !("removed" in record) &&
            record.agentName === actor.username &&
            record.roomId === actor.roomId
          ) {
            result.set(task.invocationId, {
              focusDropped: {
                worktreeId: record.id,
                path: record.path,
                branch: record.branch,
                reason: zhText(
                  serverText("worktree.focusOtherOwner", {
                    owner: record.ownerName,
                    requester: task.ownerName,
                  }),
                ),
              },
            });
            continue;
          }
          throw new HiveError(
            "WORKTREE_UNSAFE",
            serverText("error.worktree.otherTask", {
              path: record.path,
              owner: record.ownerName,
              agent: record.agentName,
              room: record.roomId,
              requester: task.ownerName,
            }),
          );
        }
        if (!task.bound && !inherited && !previous) viaFocus.add(task.invocationId);
        if ("removed" in record) result.set(task.invocationId, record);
        else occupants.set(record, [...(occupants.get(record) ?? []), task.invocationId]);
      }
      const missing = new Set<ManagedWorktree>();
      const stale = new Map<ManagedWorktree, string>();
      for (const record of occupants.keys()) {
        if (await this.missingCheckout(record, repository.target)) {
          if (
            this.options
              .activeInvocations(record)
              .some((id) => !tasks.some((task) => task.invocationId === id))
          )
            throw new HiveError(
              "WORKTREE_UNSAFE",
              serverText("error.worktree.vanishedInUse", { path: record.path }),
            );
          missing.add(record);
        } else {
          if (record.phase !== "ready") {
            const error = new HiveError(
              "WORKTREE_UNSAFE",
              serverText("error.worktree.unfinished", { path: record.path }),
            );
            // 和换了分支一样：上次建或清理没做完的目录，只是被默认沿用时去掉这个选择，回默认目录开工
            if (!occupants.get(record)!.every((id) => viaFocus.has(id))) throw error;
            stale.set(record, error.message);
            continue;
          }
          try {
            await this.identity(record);
          } catch (error) {
            if (!(error instanceof WorktreeIdentityError)) throw error;
            if (error.switched) this.markSwitched(record, error.switched.current);
            // 绑定在这个目录上的任务照旧失败，原因写清楚。只是沿用「上次用的任务目录」的新任务不再被它卡住
            // （否则这个 Agent 之后每次派活都会失败）：去掉这个默认选择，并把原因带给 Agent，不静默落到默认目录
            if (!occupants.get(record)!.every((id) => viaFocus.has(id))) throw error;
            stale.set(record, error.message);
          }
        }
      }
      for (const [record, reason] of stale) {
        for (const id of occupants.get(record)!) {
          const scope = selections.find((task) => task.invocationId === id)?.sessionScope;
          result.set(id, this.dropFocus(actor, record, reason, scope));
        }
        occupants.delete(record);
      }
      for (const [record, ids] of occupants) {
        if (missing.has(record)) {
          if (
            !(await this.missingCheckout(record, repository.target)) ||
            this.options
              .activeInvocations(record)
              .some((id) => !tasks.some((task) => task.invocationId === id))
          )
            throw new HiveError(
              "WORKTREE_IDENTITY",
              serverText("error.worktree.mismatch", { path: record.path }),
            );
          this.assertRegistered(record);
          const released = this.finishRemoval(record, true);
          for (const id of ids) {
            const task = selections.find((task) => task.invocationId === id)!;
            if (
              task.bound ||
              [id, ...(task.ancestorIds ?? [])].some((ancestor) =>
                record.invocationIds.includes(ancestor),
              )
            )
              result.set(id, released);
          }
          continue;
        }
        this.assertRegistered(record);
        record.invocationIds = [...new Set([...record.invocationIds, ...ids])];
        this.save(record);
        this.bind(record, ids);
        for (const id of ids) result.set(id, record);
      }
      return result;
    });
  }

  /**
   * 仓库级写锁：同一仓库的建、删、选目录一个一个来。排队和持有的时长合起来超过阈值就记一条慢操作，
   * 看得出是谁占着锁、别人等了多久。
   */
  private async serial<Result>(
    repo: string,
    name: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const previous = this.queues.get(repo) ?? Promise.resolve();
    const queued = performance.now();
    let acquired: number | undefined;
    const next = previous
      .catch(() => undefined)
      .then(() => {
        acquired = performance.now();
        return operation();
      });
    this.queues.set(repo, next);
    let failed = false;
    try {
      return await next;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (this.queues.get(repo) === next) this.queues.delete(repo);
      const released = performance.now();
      slowOps.record({
        kind: "lock",
        name: `worktrees.lock ${name}`,
        waitMs: (acquired ?? released) - queued,
        durationMs: acquired === undefined ? 0 : released - acquired,
        repo,
        ...(failed ? { failed } : {}),
      });
    }
  }

  async create(
    workspace: string,
    actor: Participant,
    ownerName: string,
    invocationIds: string[],
    input: CreateWorktreeRequest,
    sessionScope?: string,
  ): Promise<{
    worktree: ManagedWorktree;
    reused: boolean;
    dependencies?: WorktreeDependencies;
  }> {
    this.assertWritable();
    input = createWorktreeRequestSchema.parse(input);
    const repository = await worktreeRepository(workspace);
    const created = await this.createIn(
      repository,
      actor,
      ownerName,
      invocationIds,
      input,
      sessionScope,
    );
    const dependencies = await this.prepareDependenciesFor(created.worktree);
    return { ...created, ...(dependencies ? { dependencies } : {}) };
  }

  private createIn(
    repository: Repository,
    actor: Participant,
    ownerName: string,
    invocationIds: string[],
    input: CreateWorktreeRequest,
    sessionScope?: string,
  ): Promise<{ worktree: ManagedWorktree; reused: boolean }> {
    return this.serial(repository.repo, "create", async () => {
      const existing = this.records(repository.repo).find(
        (record) => record.agentName === actor.username && record.slug === input.slug,
      );
      if (existing) {
        if (
          existing.roomId !== actor.roomId ||
          existing.ownerName !== ownerName ||
          (input.branch && existing.branch !== input.branch) ||
          (input.base && existing.base !== input.base)
        ) {
          throw new HiveError(
            "WORKTREE_CONFLICT",
            serverText("error.worktree.conflict", { path: existing.path }),
          );
        }
        return this.writing(existing.id, async () => {
          try {
            await this.identity(existing);
          } catch (error) {
            if (!(error instanceof WorktreeIdentityError) || !error.switched) throw error;
            this.markSwitched(existing, error.switched.current);
            throw new WorktreeIdentityError(
              serverText("error.worktree.reuseSwitched", {
                slug: existing.slug,
                path: existing.path,
                branch: existing.branch,
                current: error.switched.current,
              }),
              error.switched,
            );
          }
          this.assertRegistered(existing);
          existing.phase = "ready";
          delete existing.pendingRemoval;
          delete existing.discardFailed;
          delete existing.clearing;
          existing.invocationIds = [...new Set([...existing.invocationIds, ...invocationIds])];
          const board = this.options.database.upsertWhiteboardEntry(actor, {
            key: `worktree:${existing.id}`,
            slot: "in_progress",
            summary: zhText(
              serverText("worktree.created", { branch: existing.branch, path: existing.path }),
            ).slice(0, 500),
            repo: path.basename(existing.repo),
            branch: existing.branch,
            claim: { repo: existing.repo, branch: existing.branch },
          });
          this.save(existing);
          this.focus(existing, sessionScope);
          this.bind(existing, invocationIds);
          if (board.changed) this.options.onBoardChanged?.(actor.roomId);
          return { worktree: existing, reused: true };
        });
      }
      const agentSlug = actor.username
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_.-]/gu, "-")
        .replace(/^-+|-+$/g, "");
      if (!agentSlug)
        throw new HiveError(
          "WORKTREE_INVALID_REF",
          serverText("error.worktree.invalidRef", { ref: actor.username }),
        );
      const branch = input.branch ?? `feat/${agentSlug}-${input.slug}`;
      await validateBranch(repository.repo, branch);
      await this.refuseProtected(repository, branch);
      const base = input.base ?? repository.target;
      const baseCommit = await commit(
        repository.repo,
        input.base ?? `refs/heads/${repository.target}`,
      );
      const root = path.join(path.dirname(repository.repo), `${path.basename(repository.repo)}-wt`);
      await mkdir(root, { recursive: true });
      if ((await realpath(root)) !== root)
        throw new HiveError(
          "WORKTREE_IDENTITY",
          serverText("error.worktree.identity", { path: root }),
        );
      const worktreePath = path.join(root, `${agentSlug}-${input.slug}`);
      const present = await lstat(worktreePath).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
      if (present || (await branchExists(repository.repo, branch))) {
        throw new HiveError(
          "WORKTREE_CONFLICT",
          serverText("error.worktree.conflict", { path: worktreePath }),
        );
      }
      const record: ManagedWorktree = {
        ...repository,
        id: randomUUID(),
        path: worktreePath,
        branch,
        base,
        baseCommit,
        slug: input.slug,
        roomId: actor.roomId,
        agentName: actor.username,
        ownerName,
        invocationIds,
        createdAt: new Date().toISOString(),
        phase: "creating",
      };
      return this.writing(record.id, async () => {
        this.options.database.connection().transaction(() => {
          this.options.database.assertBranchClaimAvailable(repository.repo, branch);
          this.options.database
            .connection()
            .prepare(
              `INSERT INTO managed_worktrees
          (id, repo, agent_name, slug, path, branch, record) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              record.id,
              record.repo,
              record.agentName,
              record.slug,
              record.path,
              record.branch,
              JSON.stringify(record),
            );
          this.options.database.upsertWhiteboardEntry(actor, {
            key: `worktree:${record.id}`,
            slot: "in_progress",
            summary: zhText(
              serverText("worktree.created", { branch: record.branch, path: record.path }),
            ).slice(0, 500),
            repo: path.basename(record.repo),
            branch,
            claim: { repo: record.repo, branch },
          });
        })();
        this.options.onBoardChanged?.(actor.roomId);
        try {
          await git(repository.repo, [
            "worktree",
            "add",
            "-b",
            branch,
            "--",
            worktreePath,
            baseCommit,
          ]);
          const { gitDir } = await this.identity(record);
          await this.checkoutMarker(record, gitDir, true);
          this.assertRegistered(record);
          record.checkoutMarked = true;
          record.phase = "ready";
          this.focus(record, sessionScope);
          this.bind(record, invocationIds);
          this.save(record);
          return { worktree: record, reused: false };
        } catch (error) {
          if (this.stillRegistered(record)) {
            record.phase = "error";
            this.save(record);
          }
          throw error;
        }
      });
    });
  }

  /** 标记跟随 linked worktree 的私有 gitdir 一起消失。同路径、同分支、同提交重建也不能沿用旧清理请求。 */
  private async checkoutMarker(
    record: ManagedWorktree,
    gitDir: string,
    install = false,
  ): Promise<string | undefined> {
    const text = serverText("error.worktree.unverifiedMarker", { path: record.path });
    const unverified = () => new ReplacedCheckout(text);
    if (install && record.phase !== "creating") throw unverified();
    const previous = record.pendingRemoval?.legacyCheckout;
    if (!record.checkoutMarked && record.pendingRemoval && !previous) throw unverified();
    try {
      const own = await realpath(gitDir);
      if (path.dirname(own) !== path.join(record.commonDir, "worktrees")) throw unverified();
      const link = (await readFile(path.join(own, "gitdir"), "utf8")).replace(/\r?\n$/, "");
      if (path.resolve(own, link) !== path.join(record.path, ".git")) throw unverified();
      checkBackDirectory(own, link, record.path);
      const marker = path.join(own, "superhive-id");
      if (install) {
        // 只有本次 git worktree add 新建的目录才写标记，复用、扫描、清理都不能补写。
        await userFsPromises.writeFile(marker, record.id, { flag: "wx", mode: 0o600 });
      } else if (!record.checkoutMarked) {
        // 旧登记无法证明升级前的身份。只将房主本次看到的实例绑定到手动请求，
        // 摘要只能核对这一次手动选择，不能代替后台清理所需的原始标记。
        if (!(await pathMissing(marker))) throw unverified();
        // 改名后原软链还能指回同一个目录，预先建好的硬链接也能让两个指针文件
        // 原封不动地出现在新目录。选择还要绑定两个目录的实际路径和实例。
        const registration = pinRegistration(record.path, record.commonDir);
        if (registration.gitDir !== own) throw unverified();
        const hash = createHash("sha256").update(
          JSON.stringify([record.id, record.roomId, record.branch, record.path, registration.key]),
        );
        for (const name of [path.join(record.path, ".git"), path.join(own, "gitdir")]) {
          const stat = await userFsPromises.stat(name, { bigint: true });
          if (!stat.isFile() || !stat.ino) throw unverified();
          hash.update(`/${stat.dev}/${stat.ino}/${stat.birthtimeNs}/${stat.ctimeNs}`);
        }
        const current = hash.digest("hex");
        if (previous && previous !== current) throw unverified();
        return current;
      }
      const info = await lstat(marker);
      if (
        !info.isFile() ||
        info.size !== record.id.length ||
        (await readFile(marker, "utf8")) !== record.id
      )
        throw unverified();
    } catch (error) {
      if (error instanceof ReplacedCheckout || (error as NodeJS.ErrnoException).code === "ENOENT")
        throw unverified();
      throw new CheckoutUnavailable(text);
    }
  }

  /**
   * 任务目录还是登记的那一个：路径、仓库、分支都对得上。对不上时说清楚是哪一种。
   * 返回私有 gitDir 和进行到一半的变基、git am、二分查找（没有为 undefined）。变基、二分进行中 HEAD 是
   * detached 的，但只要是登记的分支在变基、二分，就照常算在分支上，Agent 被打断后能回来接着做；
   * 清理和丢弃由调用方据此拒绝
   */
  private async identity(
    record: ManagedWorktree,
    listed?: Checkout[],
    background = false,
  ): Promise<{ gitDir: string; operation: GitOperation | undefined }> {
    const params = { path: record.path, branch: record.branch };
    const stat = await lstat(record.path).catch(() => undefined);
    if (!stat)
      throw new WorktreeIdentityError(serverText("error.worktree.missingDirectory", params));
    if (!stat.isDirectory() || (await realpath(record.path)) !== record.path)
      throw new ReplacedCheckout(serverText("error.worktree.replaced", params));
    const checkout = (listed ?? (await checkouts(record.repo))).find(
      (item) => item.path === record.path,
    );
    if (checkout?.locked)
      throw new CheckoutUnavailable(serverText("error.worktree.locked", params));
    // Git 已移除工作树但还未写回执，原路径可能已换成普通目录或独立仓库。
    // linked worktree 的 .git 必须是文件。若整个路径消失，仍交给 reconcileRemoval 核实；
    // 无权读取等错误不能当成缺失。
    if (!record.pendingRemoval && !checkout)
      throw new WorktreeIdentityError(serverText("error.worktree.notCheckout", params));
    const link = await lstat(path.join(record.path, ".git")).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (record.pendingRemoval && !link && (await pathMissing(record.path)))
      throw new WorktreeIdentityError(serverText("error.worktree.missingDirectory", params));
    // 独立仓库的 .git 目录留给下面的仓库归属核对，以保留原有的具体错误。
    if (!link?.isFile() && (record.pendingRemoval || !link?.isDirectory()))
      throw new ReplacedCheckout(serverText("error.worktree.replaced", params));
    const known =
      background && record.phase === "ready" && !record.pendingRemoval
        ? await scanGitDir(record)
        : undefined;
    // 一条 rev-parse 同时问两件事，按参数顺序各输出一行：仓库共用的 .git，和这个目录自己的 gitdir
    const [commonDir, gitDir] = known
      ? [record.commonDir, known]
      : await git(record.path, [
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
          "--git-dir",
        ])
          .then(async (output) => {
            const [common, own, extra] = gitLines(output);
            if (!common || !own || extra !== undefined)
              throw new Error("Invalid worktree registration");
            return Promise.all([realpath(common), realpath(own)]);
          })
          .catch((error: unknown) => {
            // 机器忙（git 超时）照旧抛出，可以稍后重试；目录里根本不是 Git 仓库就是被换掉了
            if (error instanceof HiveError && error.code === "WORKTREE_GIT_LIMIT") throw error;
            throw new WorktreeIdentityError(serverText("error.worktree.replaced", params));
          });
    if (commonDir !== record.commonDir)
      throw new ReplacedCheckout(serverText("error.worktree.otherRepository", params));
    if (!link.isFile()) throw new ReplacedCheckout(serverText("error.worktree.replaced", params));
    // 恢复时，另一仓库的工作树也有 .git 文件。只用仓库归属确认替换，不因原仓库的列表漏项而继续删除。
    if (!checkout)
      throw new WorktreeIdentityError(serverText("error.worktree.notCheckout", params));
    if (record.checkoutMarked || record.pendingRemoval) await this.checkoutMarker(record, gitDir);
    const operation = await gitOperation(gitDir);
    if (!checkout.branch) {
      // 登记的分支正在变基、二分：git 把 HEAD 分离了，但这不是有人切走了分支
      if (operation?.branch !== record.branch)
        throw new WorktreeIdentityError(serverText("error.worktree.detached", params));
    } else if (checkout.branch !== record.branch)
      // 最常见的：有人在任务目录里直接 git checkout/switch 到了别的分支
      throw new WorktreeIdentityError(
        serverText("error.worktree.branchChanged", { ...params, current: checkout.branch }),
        { registered: record.branch, current: checkout.branch },
      );
    return { gitDir, operation: operation?.kind };
  }

  private async missingCheckout(
    record: ManagedWorktree,
    expectedTarget: string,
    snapshot?: RepositorySnapshot,
  ): Promise<boolean> {
    if (!(await pathMissing(record.path))) return false;
    const repository =
      snapshot && snapshot.repository.repo === record.repo
        ? snapshot.repository
        : await worktreeRepository(record.repo);
    if (
      repository.repo !== record.repo ||
      repository.commonDir !== record.commonDir ||
      repository.target !== expectedTarget ||
      record.target !== expectedTarget
    )
      throw new HiveError(
        "WORKTREE_IDENTITY",
        serverText("error.worktree.identity", { path: record.path }),
      );
    const hasCheckout = snapshot
      ? snapshot.checkouts.some((checkout) => checkout.path === record.path)
      : (await checkouts(record.repo)).some((checkout) => checkout.path === record.path);
    if (hasCheckout) return false;
    if (snapshot?.tips.has(`refs/heads/${record.branch}`)) return false;
    return (
      (await removalBranchState(record.repo, record.branch, record.baseCommit, worktreeGit)) ===
      "absent"
    );
  }

  /** 依次和远端、本机的主分支比，哪个能证明已合入就用哪个。分支不能拿自己当证据 */
  private async merged(
    record: RepositoryRef,
    tip: string,
    targets: MergeTarget[],
  ): Promise<MergeResult> {
    for (const target of targets) {
      if (target.ref === `refs/heads/${record.branch}`) continue;
      const result = await this.mergedInto(record, tip, target.commit);
      if (result.merged)
        return {
          status: {
            ...result,
            mergedInto: target.name,
            // 有远端主分支却只在本机那条上找到：合是合了，还没推
            ...(target === targets[0] ? {} : { unpushed: true as const }),
          },
          evidence: target,
        };
    }
    return { status: { merged: false } };
  }

  private async mergedInto(
    record: RepositoryRef,
    tip: string,
    target: string,
  ): Promise<MergeCheck> {
    const key = `${record.repo}\0${tip}\0${target}`;
    const before = this.history.fullHistoryVersion(record);
    const cached = this.mergeCache.get(key);
    if (cached && before) return cached;
    const result = await slowOps.track("worktrees.merged", { repo: record.path }, () =>
      this.history.check(record, tip, target),
    );
    // 历史补全以后，同样两个提交算出来的会不一样
    if (!before || before !== this.history.fullHistoryVersion(record)) return result;
    if (this.mergeCache.size >= MERGE_CACHE_LIMIT)
      this.mergeCache.delete(this.mergeCache.keys().next().value!);
    this.mergeCache.set(key, result);
    return result;
  }

  async status(
    record: ManagedWorktree,
    expectedTarget = record.target,
    snapshot?: RepositorySnapshot,
    access = snapshot?.access,
  ): Promise<InspectedStatus> {
    const status = await slowOps.track("worktrees.status", { repo: record.path }, () =>
      this.inspect(record, expectedTarget, snapshot, access),
    );
    const dependencies = this.dependencies(record.id);
    const settled = !this.dependencyJobs.has(record.id);
    return {
      ...status,
      ...(dependencies ? { dependencies } : {}),
      removable: status.removable && settled,
      clearable: clearable(status) && settled,
      discardable: discardable(status) && settled,
    };
  }

  /** snapshot：列表开头整个仓库读一次的 checkout 和分支提交，省得每条任务线各读一遍 */
  private async inspect(
    record: ManagedWorktree,
    expectedTarget: string,
    snapshot?: RepositorySnapshot,
    access?: CheckoutAccess,
  ): Promise<InspectedStatus> {
    const activeInvocationIds = this.options.activeInvocations(record);
    try {
      if (record.target !== expectedTarget)
        throw new HiveError(
          "WORKTREE_IDENTITY",
          serverText("error.worktree.identity", { path: record.path }),
        );
      if (await this.missingCheckout(record, expectedTarget, snapshot))
        return {
          worktree: record,
          dirty: false,
          untracked: false,
          ignored: false,
          merged: false,
          missing: true,
          activeInvocationIds,
          removable: activeInvocationIds.length === 0,
        };
      const { operation, gitDir } = await this.identity(
        record,
        snapshot?.checkouts,
        snapshot?.background && snapshot.repository.commonDir === record.commonDir,
      );
      checkPrimaryEntry(access ?? (await this.checkoutAccess(record)), record.path, gitDir);
      const kept = snapshot?.protected ?? (await protectedBranches(record.repo, record.target));
      if (isProtected(kept, record.branch))
        throw new ProtectedCheckout(
          "WORKTREE_UNSAFE",
          serverText("error.worktree.onProtectedBranch", { branch: record.branch }),
        );
      const legacyCheckout = record.checkoutMarked
        ? undefined
        : await this.checkoutMarker(record, gitDir);
      const tip = snapshot?.tips.get(`refs/heads/${record.branch}`);
      const known = snapshot && targetsFrom(snapshot.tips, record.target);
      const targets = known?.some((item) => item.name === record.target)
        ? known
        : await mergeTargets(record.repo, record.target);
      const headCommit = tip ?? (await commit(record.repo, `refs/heads/${record.branch}`));
      const later = (error: unknown) => {
        throw new CleanupDeferred(error instanceof Error ? error.message : String(error));
      };
      const { dirty, untracked, hidden, ignoredFiles, deepScan, matches } = await this.changes(
        record.path,
        record.checkoutMarked ? interruptedRemoval(record, headCommit)?.missing : undefined,
        false,
        snapshot?.background ? "background" : "deferred",
      ).catch(later);
      if (snapshot?.background && !operation && !matches(record.branch, headCommit))
        throw new CheckoutUnavailable(serverText("error.worktree.mismatch", { path: record.path }));
      const { status: merged } = await this.merged(record, headCommit, targets);
      // 整个目录可能有十几万个文件，只有可能要清理的才看一遍；没合入的等点开「丢弃并删除」再看
      if (
        merged.merged &&
        !dirty &&
        !untracked &&
        !operation &&
        !this.dependencyJobs.has(record.id)
      )
        append(ignoredFiles, await deepScan().catch(later));
      this.checkBoundary(record, gitDir);
      const ignored = ignoredFiles.length > 0;
      return {
        worktree: record,
        dirty,
        [checkoutGitDir]: gitDir,
        ...(legacyCheckout ? { legacyCheckout } : {}),
        untracked,
        ...(hidden ? { hidden } : {}),
        ignored,
        ...(ignored ? { ignoredFiles: ignoredFiles.slice(0, IGNORED_FILES_LIMIT) } : {}),
        headCommit,
        ...merged,
        ...(operation ? { operation } : {}),
        activeInvocationIds,
        // 正在变基、二分：分支这时可能看着「已合入」（还停在变基前的提交上），但里面的活没做完
        removable:
          !operation &&
          !dirty &&
          !untracked &&
          !ignored &&
          merged.merged &&
          activeInvocationIds.length === 0,
      };
    } catch (error) {
      const switched = error instanceof WorktreeIdentityError ? error.switched : undefined;
      // 只是换了分支：目录本身是好的，照常看有没有未提交的文件（房主据此判断能不能切回）
      const changes = switched ? await this.changes(record.path).catch(() => undefined) : undefined;
      return {
        worktree: record,
        dirty: changes?.dirty ?? false,
        ...(changes?.hidden ? { hidden: true as const } : {}),
        untracked: changes?.untracked ?? false,
        ignored: false,
        merged: false,
        activeInvocationIds,
        removable: false,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof HiveError && error.text ? { errorText: error.text } : {}),
        ...(error instanceof ReplacedCheckout
          ? { [cleanupIssue]: "replaced" as const }
          : error instanceof CheckoutUnavailable || error instanceof CleanupDeferred
            ? { [cleanupIssue]: "retry" as const }
            : switched || error instanceof ProtectedCheckout
              ? {}
              : { [cleanupIssue]: "uncertain" as const }),
        ...(switched ? { branchSwitched: switched } : {}),
      };
    }
  }

  /**
   * 同时读取提交、分支、普通文件和忽略文件。返回的 settled、removeIgnored 用在动手删的时候：核对要花时间，
   * 确认这期间 HEAD 和文件都没变过。deferred 和 background 模式下不看依赖目录里面、也不找藏着的仓库（文件多），由调用方决定要不要看。
   * leftoverDeletions 是上次清理停下时缺的那些已跟踪文件（missingKey），现在缺的还是那些就不算改动。
   * pinned 是动手删之前、还没做任何核对时记下的目录：核对的和删的都得是它，中间换成了别的就算有改动
   */
  private async changes(
    directory: string,
    leftoverDeletions?: string,
    beforeRemoval: boolean | "manual" = false,
    scan: "full" | "deferred" | "background" = "full",
    pinned?: PinnedCheckout,
    manualMain?: string,
  ) {
    const root = pinned ?? identifyCheckout(directory);
    // 暂存删除（D.）仍然挡住清理。
    const missing = (entry: string) => entry.startsWith("1 .D N... ");
    const listed = async (final?: typeof git) => {
      const status = await (final ?? git)(directory, [
        // 末次检查要确认索引没有被改写，别让 status 自己刷新它。
        ...(final ? ["--no-optional-locks"] : []),
        // 后台不需要用多个线程同时检查索引里的文件。只影响本次 Git 进程。
        ...(scan === "background" ? ["-c", "core.preloadIndex=false"] : []),
        "status",
        "--porcelain=v2",
        "-z",
        "--branch",
        "--no-ahead-behind",
        "--ignore-submodules=none",
        // matching 只列出直接匹配规则的目录，不逐个列出 node_modules 里的文件。
        "--untracked-files=all",
        "--ignored=matching",
      ]);
      const entries = status.split("\0").filter(Boolean);
      // porcelain v2 的普通条目在路径前有八个字段。保留路径中的空格、换行和前导短横线。
      const lost = entries.filter(missing).map((entry) => entry.split(" ").slice(8).join(" "));
      // git status 一回来就看，不等别的检查：文件夹这时还没动过，刚才列的就还作数
      return { entries, lost, key: lost.length ? missingKey(directory, lost) : undefined };
    };
    const look = async () => {
      const [now, hidden] = await Promise.all([listed(), hiddenChanges(directory, git)]);
      return { ...now, hidden };
    };
    const isIgnored = (entry: string) => entry.startsWith("! ");
    const snapshot = await look();
    const { entries } = snapshot;
    const ignored = entries.filter(isIgnored).map((entry) => entry.slice(2));
    // 要在下面看里面有什么之前记。只有真要删的时候才用得上：每个目录都得走到
    const directories: Directories = beforeRemoval
      ? await surveyDirectories(directory, ignored)
      : new Map();
    const plain: PlainFiles | undefined = beforeRemoval ? new Map() : undefined;
    // 手工面板已经核对过实际主目录。独立 gitdir 或 core.worktree 下，首项未必是那里。
    let known = manualMain ? Promise.resolve(manualMain) : undefined;
    const main = () => (known ??= checkouts(directory).then((listed) => listed[0]!.path));
    const deepScan = async () =>
      (
        await Promise.all([
          preciousDependencies(directory, ignored, main, plain),
          nestedRepositories(directory, ignored),
        ])
      ).flat();
    const ignoredFiles = await ignoredBlockers(directory, ignored, main, plain);
    if (scan === "full") append(ignoredFiles, await deepScan());
    const settled = async () => {
      if (!isDeepStrictEqual(await look(), snapshot)) return false;
      try {
        assertInPlace(root);
        return true;
      } catch (error) {
        if (error instanceof UnexpectedFile) return false;
        throw error;
      }
    };
    const changedDuringScan = beforeRemoval && !(await settled());
    const contents = beforeRemoval === "manual" ? new Map<string, Dirent[]>() : undefined;

    // 缺的正好是清理停下时缺的那些，才是它删的。多一个少一个，或者补回来又删掉，都有别人动过
    const leftover = snapshot.key !== undefined && snapshot.key === leftoverDeletions;
    return {
      hidden: snapshot.hidden || undefined,
      dirty:
        snapshot.hidden ||
        changedDuringScan ||
        entries.some((entry) => !/^[#!?] /.test(entry) && !(leftover && missing(entry))),
      untracked: entries.some((entry) => entry.startsWith("? ")),
      missingTracked: snapshot.lost,
      missingKey: snapshot.key,
      ignoredFiles,
      deepScan,
      matches: (branch: string, tip: string) =>
        entries.includes(`# branch.head ${branch}`) && entries.includes(`# branch.oid ${tip}`),
      settled,
      removeIgnored: (reviewed: ReviewedFiles, sameDepth?: () => boolean) =>
        removeIgnored(
          directory,
          root,
          directories,
          ignored,
          reviewed,
          plain ?? new Map(),
          main,
          sameDepth,
        ),
      /** 还是核对过的那个目录。同步的，放在动手前最后一步 */
      assertInPlace: () => assertInPlace(root),
      /** 手工工作树还要遍历目录。遍历前后都核对工作区、占用和锁，最后直接交给 Git。 */
      confirmRemoval: (confirm: () => void) => {
        if (contents) {
          confirm();
          assertInPlace(root);
          checkManualContents(directory, contents);
        }
        confirm();
        assertInPlace(root);
      },
      /**
       * 忽略文件删完以后再看一遍：应该一个都不剩，别的和核对时一样。不一样就抛 UnexpectedFile。
       * 要走遍整个目录的先做，离动手最近的只留 ready 和这一次 git status
       */
      cleared: async (
        { gitDir, commonDir }: ReturnType<typeof pinRegistration>,
        ready: () => Promise<() => void>,
      ) => {
        const versions: RemainingVersions = new Map();
        const [nested] = await nestedRepositories(directory, [], versions, contents);
        if (nested) throw new UnexpectedFile(nested);
        const {
          value: [confirm, now, hidden],
          checkIndex,
        } = await withIndexSnapshot(gitDir, (indexFile, track) => {
          const index = { gitDir, commonDir, indexFile, track };
          const run: typeof git = async (cwd, args, input, encoding) =>
            gitOutput(await recordedGit(cwd, args, input, encoding, index));
          return finishIndexReads(ready(), listed(run), hiddenChanges(directory, run, versions));
        });
        const left = { ...now, hidden };
        const kept = entries.filter((entry) => !isIgnored(entry));
        if (isDeepStrictEqual(left, { ...snapshot, entries: kept }))
          return {
            confirm,
            checkFiles: () => {
              assertRemaining(directory, versions);
              checkIndex();
            },
          };
        // 新来的那一条是哪个文件；提交变了、文件没了这类说不出是哪个，就说这个目录
        const late = left.entries.find((entry) => /^[?!] /.test(entry) && !kept.includes(entry));
        throw new UnexpectedFile(late?.slice(2) ?? "");
      },
      /** 现在缺了哪些已跟踪的文件 */
      missingNow: async () => (await listed()).key,
    };
  }

  /**
   * 删掉整个目录，之前的核对都要已经通过。git 只拦没提交的改动和未跟踪的文件，忽略文件会不声不响地带走，
   * 所以先自己逐个认、逐个删，剩下的交给 git worktree remove。不加 --force：这时冒出改动，git 会拒绝。
   *
   * 逐个删可能要好几秒，这期间目录可能又被用上。所以删完再核对一次能不能清：ready 先做要等的检查，
   * 再返回最后同步比一遍的那一步，不能清了要自己抛错；紧接着调用 started，然后就让 git 动手。
   * git 动手之前停下的都抛 RemovalInterrupted 或 HiveError，这时目录和分支都还在。之后停下的，一个文件都没少时
   * 也抛 RemovalInterrupted，少了抛 RemovalHalfway
   */
  private async removeCheckout(
    { repo, registration }: { repo: string; registration: ReturnType<typeof pinRegistration> },
    directory: string,
    changes: Awaited<ReturnType<WorktreeManager["changes"]>>,
    reviewed = NOTHING_REVIEWED,
    ready: () => Promise<() => void>,
    started: () => void = () => undefined,
    sameDepth: () => boolean,
  ): Promise<void> {
    // 删分支时目录和登记已经不在了，不能把这项检查并进删除之后还会用的 sameDepth。
    const current = () => sameDepth() && registration.current();
    try {
      if (!current()) throw removalInterrupted(directory);
      await changes.removeIgnored(reviewed, () => sameDepth() && registration.linked());
      const { confirm, checkFiles } = await changes.cleared(registration, ready);
      changes.confirmRemoval(confirm);
      if (!current()) throw removalInterrupted(directory);
      // 登记清理进度可能在等待数据库写锁。登记后、启动 Git 前最后核对一次。
      started();
      // git status 读完到登记完成之间新建的忽略文件、原位改过的隐藏文件，Git 都会直接删掉。
      changes.assertInPlace();
      checkFiles();
      if (!current()) throw removalInterrupted(directory);
    } catch (error) {
      if (error instanceof HiveError || error instanceof CleanupDeferred) throw error;
      throw error instanceof UnexpectedFile
        ? new RemovalInterrupted(
            "WORKTREE_UNSAFE",
            serverText("error.worktree.removalStopped", { path: path.join(directory, error.path) }),
          )
        : new RemovalInterrupted(
            "WORKTREE_GIT_FAILED",
            serverText("error.worktree.operation", {
              reason: error instanceof Error ? error.message : String(error),
            }),
          );
    }
    let untouched = false;
    try {
      const result = await worktreeGit(repo, ["worktree", "remove", "--", directory]);
      // 128 是 git 自己的检查没通过，一个文件都没动；删到一半失败是别的退出码
      untouched = result.code === 128;
      gitOutput(result);
    } catch (error) {
      // 没起来的、刚起来就被结束的，也一个文件都没动。不分清楚的话，房主以后自己删的文件会被当成清理留下的。
      // 只看这一次：再看一遍的话，中间房主删掉的就混进来了
      untouched ||= neverStarted.has(error as object);
      const reason =
        (error instanceof HiveError && error.text) ||
        serverText("error.worktree.operation", { reason: (error as Error).message });
      if (!untouched) {
        const missing = await changes.missingNow().catch(() => {
          throw new RemovalHalfway(reason);
        });
        if (missing) throw new RemovalHalfway(reason, missing);
      }
      throw new RemovalInterrupted("WORKTREE_GIT_FAILED", reason);
    }
  }

  /**
   * 列出任务线状态。只读，不进写锁：建、删、选目录不会排在这一长串 git 检查后面（#3944：
   * 一次扫 17 条约 110 秒，期间 Agent 开工前选目录全部超时）。读到的可能是写操作进行中的
   * 中间状态，所以正在建/删的一律不算可清理；真正删除时 remove() 会在写锁里重新确认。
   */
  async list(workspace: string, options: { fresh?: boolean } = {}): Promise<WorktreeStatus[]> {
    // 同一个目录同时来的请求共用一次仓库识别（rev-parse、worktree list、找默认分支）
    let pending = this.repositoryInflight.get(workspace);
    if (!pending || options.fresh) {
      pending = worktreeRepository(workspace);
      const current = pending;
      this.repositoryInflight.set(workspace, current);
      void current
        .finally(() => {
          if (this.repositoryInflight.get(workspace) === current)
            this.repositoryInflight.delete(workspace);
        })
        .catch(() => undefined);
    }
    const repository = await pending;
    return slowOps.track("worktrees.list", { repo: repository.repo }, () =>
      options.fresh ? this.listIn(repository, true) : this.sharedList(repository),
    );
  }

  /**
   * 同一个仓库同时来的列表请求（面板轮询、多个标签页、Agent 查任务目录）共用进行中的那次扫描。
   * 扫描开始后有写操作碰过任何任务线、或多了新登记的任务线，就不共用，重新扫。能不能清理每次都按
   * 最新的记录和正在执行的任务重新判断。扫完以后不整份复用：下一次请求照常读一遍分支提交，
   * 没变的任务线走 statusCache，有人刚提交的那条马上重查。
   */
  private async sharedList(repository: Repository): Promise<WorktreeStatus[]> {
    const key = `${repository.repo}\0${repository.target}`;
    let scan = this.listInflight.get(key);
    if (!scan || scan.generation !== this.listGeneration) {
      const generation = this.listGeneration;
      const running = this.listIn(repository);
      scan = { generation, running };
      const current = scan;
      this.listInflight.set(key, current);
      void running
        .finally(() => {
          if (this.listInflight.get(key) === current) this.listInflight.delete(key);
        })
        .catch(() => undefined);
    }
    const statuses = await scan.running;
    return this.relive(repository, statuses) ?? this.listIn(repository);
  }

  /** 共用的扫描结果配上最新的记录；扫描之后才登记的任务线不在结果里，返回 undefined 让调用方重扫 */
  private relive(repository: Repository, statuses: WorktreeStatus[]): WorktreeStatus[] | undefined {
    const records = this.records(repository.repo);
    const scanned = new Set(statuses.map((status) => status.worktree.id));
    if (records.some((record) => !scanned.has(record.id))) return undefined;
    const current = new Map(records.map((record) => [record.id, record]));
    const result = statuses.flatMap((status) => {
      const record = current.get(status.worktree.id);
      return record ? [this.live(status, record)] : [];
    });
    this.pruneCleanupBatches(result);
    return result;
  }

  private async listIn(repository: Repository, fresh = false): Promise<WorktreeStatus[]> {
    const records = this.records(repository.repo);
    // 刷新不能沿用之前在途的检查。读快照之前就记下版本，排队的旧检查也不能覆盖刷新结果。
    const epochs = records.map(({ id }) => {
      if (fresh) this.invalidate(id);
      return this.statusEpochs.get(id) ?? 0;
    });
    const snapshot = await this.buildSnapshot(repository);
    const { tips } = snapshot;
    const shallow = this.history.snapshot(repository).listKey;
    const registrationKey = createHash("sha256")
      .update(JSON.stringify(snapshot.access.registrations))
      .digest("hex");
    const statuses: Array<WorktreeStatus | undefined> = Array.from({ length: records.length });
    let next = 0;
    const worker = async () => {
      while (next < records.length) {
        const index = next++;
        const record = records[index]!;
        const fingerprint = [
          repository.target,
          shallow ?? "",
          JSON.stringify(snapshot.access.managedRoutes),
          registrationKey,
          snapshot.access.protectedRegistration ?? "",
          tips.get(`refs/heads/${record.branch}`) ?? "",
          ...targetsFrom(tips, repository.target).map(
            (target) => `${target.name}=${target.commit}`,
          ),
        ].join("\0");
        statuses[index] = await this.cachedStatus(
          record,
          repository.target,
          fingerprint,
          snapshot,
          epochs[index]!,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(STATUS_CONCURRENCY, records.length) }, worker));
    const current = new Map(this.records(repository.repo).map((record) => [record.id, record]));
    const result = statuses
      .filter((status): status is WorktreeStatus => Boolean(status))
      .flatMap((status) => {
        // 检查期间被删掉的不再列出；记录本身（阶段、绑定的任务）以最新的为准
        const record = current.get(status.worktree.id);
        return record ? [this.live(status, record)] : [];
      });
    this.pruneCleanupBatches(result);
    return result;
  }

  /** 缓存里的 git 检查结果配上最新的记录和正在执行的任务，重新判断能不能清理 */
  private live(status: WorktreeStatus, record: ManagedWorktree): WorktreeStatus {
    const activeInvocationIds = this.options.activeInvocations(record);
    const idle = activeInvocationIds.length === 0;
    const clean = status.missing || cleanAndMerged(status);
    const dependencies = this.dependencies(record.id);
    const settled = !this.writes.has(record.id) && !this.dependencyJobs.has(record.id);
    return {
      ...status,
      worktree: record,
      activeInvocationIds,
      ...(dependencies ? { dependencies } : {}),
      removable: clean && idle && settled,
      clearable: clearable({ ...status, activeInvocationIds }) && settled,
      discardable: discardable({ ...status, worktree: record, activeInvocationIds }) && settled,
    };
  }

  /** 库里的任务线登记换了 Agent 名字（本机 Agent 改名）：缓存的状态里还是旧名字，全部重查 */
  agentRenamed(): void {
    for (const id of [...this.statusCache.keys()]) this.invalidate(id);
  }

  private invalidate(id: string): void {
    this.statusEpochs.set(id, (this.statusEpochs.get(id) ?? 0) + 1);
    // 进行中的扫描可能读到这条的中间状态：不再让后来的请求共用
    this.listGeneration++;
    this.statusCache.delete(id);
  }

  /** 在写锁里改动一条任务线：前后都作废它的状态缓存，进行中的只读检查结果也不会被留下 */
  private async writing<Result>(id: string, operation: () => Promise<Result>): Promise<Result> {
    this.writes.set(id, (this.writes.get(id) ?? 0) + 1);
    this.invalidate(id);
    try {
      return await operation();
    } finally {
      const left = (this.writes.get(id) ?? 1) - 1;
      if (left > 0) this.writes.set(id, left);
      else this.writes.delete(id);
      this.invalidate(id);
    }
  }

  private async cachedStatus(
    record: ManagedWorktree,
    expectedTarget: string,
    fingerprint: string,
    snapshot: RepositorySnapshot,
    epoch: number,
  ): Promise<WorktreeStatus> {
    // 分支提交变化会立刻通过 fingerprint 失效，写操作通过 invalidate() 立即失效；
    // 60s TTL 仅缓冲未提交文件状态，且以完成时间计，避免耗时较长的冷扫描未返回就先过期
    const ttl = this.options.statusCacheMs ?? 60_000;
    const cached = this.statusCache.get(record.id);
    if (cached && cached.fingerprint === fingerprint && Date.now() - cached.at < ttl) {
      if (record.checkoutMarked) return this.live(cached.status, record);
      // 旧登记同名重建后两个提交号都可能不变。用上次验证过的 gitdir 核对当前实例，不重跑 Git。
      const gitDir = cached.status[checkoutGitDir];
      if (gitDir && cached.status.legacyCheckout) {
        const current = await this.checkoutMarker(record, gitDir).catch(() => undefined);
        if (current === cached.status.legacyCheckout) return this.live(cached.status, record);
      }
    }
    // 同一时刻几个人同时打开列表：同一条任务线只检查一次，大家共用结果
    const key = `${record.id}\0${epoch}\0${fingerprint}`;
    const pending = this.statusInflight.get(key);
    if (pending) return this.live(await pending, record);
    const running = this.status(record, expectedTarget, snapshot);
    this.statusInflight.set(key, running);
    try {
      const status = await running;
      // 检查期间有写操作（建、删）碰过这条任务线，结果可能是中间状态，不留给后面的人用
      if (
        ttl > 0 &&
        (this.statusEpochs.get(record.id) ?? 0) === epoch &&
        !this.writes.has(record.id)
      )
        this.statusCache.set(record.id, { status, at: Date.now(), fingerprint });
      return this.live(status, record);
    } finally {
      if (this.statusInflight.get(key) === running) this.statusInflight.delete(key);
    }
  }

  /** 主分支不能登记成任务线：任务线合入后会连分支一起删 */
  private async refuseProtected(repository: Repository, branch: string): Promise<void> {
    if (isProtected(await protectedBranches(repository.repo, repository.target), branch))
      throw new HiveError(
        "WORKTREE_CLAIM_CONFLICT",
        serverText("error.worktree.registerProtected", { branch }),
      );
  }

  /**
   * 房主修好「被换了分支」的任务目录：
   * - restore：在目录里切回登记的分支。只在工作区干净（没有未提交、未跟踪的文件）时做，免得把改动带过去或弄丢；
   * - adopt：按目录现在的分支重新登记。新分支不能已被别的任务线登记或占用。
   * 两种都要等绑定在这个目录上的任务全部结束，免得 Agent 正在里面干活时目录变了。
   */
  async repair(
    workspace: string,
    id: string,
    action: "restore" | "adopt",
  ): Promise<WorktreeStatus> {
    this.assertWritable();
    const repository = await worktreeRepository(workspace);
    return this.serial(repository.repo, `repair ${action}`, async () => {
      const record = this.records(repository.repo).find((item) => item.id === id);
      if (!record)
        throw new HiveError(
          "WORKTREE_UNREGISTERED",
          serverText("error.worktree.unregistered", { path: id }),
        );
      return this.writing(record.id, async () => {
        const status = await this.status(record, repository.target);
        const switched = status.branchSwitched;
        if (!switched)
          throw new HiveError(
            "WORKTREE_NOT_SWITCHED",
            serverText("error.worktree.notSwitched", { path: record.path }),
          );
        const active = this.options.activeInvocations(record);
        if (active.length)
          throw new HiveError(
            "WORKTREE_BUSY",
            serverText("error.worktree.repairBusy", { path: record.path, count: active.length }),
          );
        if (action === "restore") {
          const changes = await this.changes(record.path);
          if (changes.dirty || changes.untracked)
            throw new HiveError(
              "WORKTREE_DIRTY",
              serverText("error.worktree.restoreDirty", {
                path: record.path,
                branch: record.branch,
              }),
            );
          const elsewhere = (await checkouts(record.repo)).some(
            (item) =>
              item.branch &&
              foldName(item.branch) === foldName(record.branch) &&
              item.path !== record.path,
          );
          if (elsewhere || !(await branchExists(record.repo, record.branch)))
            throw new HiveError(
              "WORKTREE_BRANCH_GONE",
              serverText("error.worktree.restoreBranchGone", { branch: record.branch }),
            );
          await validateBranch(record.repo, record.branch);
          // 分支名已核对过合法、存在、不以 - 开头
          await git(record.path, ["switch", "--no-guess", record.branch]);
        } else {
          const branch = switched.current;
          await validateBranch(record.repo, branch);
          await this.refuseProtected(repository, branch);
          const taken = this.records(record.repo).some(
            (item) => item.id !== record.id && foldName(item.branch) === foldName(branch),
          );
          if (taken)
            throw new HiveError(
              "WORKTREE_CLAIM_CONFLICT",
              serverText("error.worktree.adoptTaken", { branch, path: record.path }),
            );
          try {
            this.options.database.assertBranchClaimAvailable(
              record.repo,
              branch,
              (
                this.options.database
                  .connection()
                  .prepare("SELECT id FROM whiteboard_entries WHERE room_id = ? AND key = ?")
                  .get(record.roomId, `worktree:${record.id}`) as { id: string } | undefined
              )?.id,
            );
          } catch {
            throw new HiveError(
              "WORKTREE_CLAIM_CONFLICT",
              serverText("error.worktree.adoptTaken", { branch, path: record.path }),
            );
          }
          const previous = record.branch;
          this.assertRegistered(record);
          record.branch = branch;
          delete record.keepBranch;
          delete record.pendingRemoval;
          this.options.database
            .connection()
            .prepare("UPDATE managed_worktrees SET branch = ?, record = ? WHERE id = ?")
            .run(branch, JSON.stringify(record), record.id);
          this.options.audit?.(
            `任务目录 ${record.path} 按当前分支重新登记：${previous} → ${branch}`,
            {
              roomId: record.roomId,
              agentName: record.agentName,
              worktreeId: record.id,
            },
          );
        }
        await this.identity(record);
        this.markRegistered(record);
        return this.status(record, repository.target);
      });
    });
  }

  async remove(
    workspace: string,
    input: {
      path: string;
      deleteBranch?: boolean;
      /**
       * 房主在面板上确认连分支一起删时，看到的是哪一次「保留分支」的选择（ManagedWorktree.keepBranch）。
       * 对得上才能改过来：不带的、确认框打开以后又有人选过保留的，都照旧保留
       */
      keepBranch?: string | undefined;
      expectedCommit?: string;
      legacyCheckout?: string | undefined;
      expected?: Pick<ManagedWorktree, "id" | "roomId" | "branch">;
      batchId?: string;
      automatic?: boolean;
      resume?: boolean;
      /** 房主看过的残留文件清单的凭据：只在单独确认时带，自动清理、批次和 Agent 都没有 */
      leftovers?: string | undefined;
    },
  ): Promise<RemovalResult> {
    this.assertWritable();
    const expected = input.expected ?? this.allRecords().find((item) => item.path === input.path);
    const repository = await worktreeRepository(workspace);
    return this.serial(repository.repo, "remove", async () => {
      const record = this.records(repository.repo).find((item) => item.path === input.path);
      if (!record)
        throw new HiveError(
          "WORKTREE_UNREGISTERED",
          serverText("error.worktree.unregistered", { path: input.path }),
        );
      const unsafe = () =>
        new HiveError("WORKTREE_UNSAFE", serverText("error.worktree.unsafe", { path: input.path }));
      if (
        record.id !== expected?.id ||
        record.roomId !== expected.roomId ||
        record.branch !== expected.branch
      )
        throw unsafe();
      return this.writing(record.id, async () => {
        // 说过要留着分支就先记下：这次没清成、登记又恢复成没清理过的样子，之后的自动清理也得照办。
        // 每次都换新的编号，之前打开的确认框就改不了它
        if (input.deleteBranch === false && !input.resume) {
          record.keepBranch = randomUUID();
          this.save(record);
        }
        const checkout = pinCheckout(record.path, record.commonDir);
        const access = await this.checkoutAccess(repository);
        const status = await this.status(record, repository.target, undefined, access);
        if (status.operation) throw operationInProgress(record.path, status.operation);
        const automaticBatch = input.automatic && input.batchId && record.phase === "ready";
        if (
          automaticBatch &&
          (status[cleanupIssue] === "retry" ||
            status.activeInvocationIds.length ||
            this.dependencyJobs.has(record.id))
        )
          throw new CleanupDeferred(status.error);
        if (automaticBatch && status[cleanupIssue] === "uncertain")
          throw new CleanupUncertain(status.error);
        const withLeftovers = Boolean(input.leftovers && !input.automatic && !input.batchId);
        if (
          !(status.removable || (withLeftovers && status.clearable)) ||
          this.dependencyJobs.has(record.id)
        )
          throw unsafe();
        if (status.missing) {
          if (
            input.expectedCommit ||
            !(await this.missingCheckout(record, repository.target)) ||
            this.options.activeInvocations(record).length ||
            !this.stillRegistered(record)
          )
            throw unsafe();
          this.finishRemoval(record, true);
          return { removed: true, branchDeleted: true };
        }
        if (!checkout) throw unsafe();
        if (
          !record.checkoutMarked &&
          (input.automatic ||
            input.resume ||
            input.batchId ||
            !input.expected ||
            !input.expectedCommit ||
            !input.legacyCheckout ||
            input.legacyCheckout !== status.legacyCheckout)
        )
          throw reviewLegacy(record);
        const tip = await commit(record.repo, `refs/heads/${record.branch}`);
        if (status.headCommit !== tip || (input.expectedCommit && tip !== input.expectedCommit))
          throw unsafe();
        const deleteBranch =
          input.deleteBranch !== false &&
          (!record.keepBranch || input.keepBranch === record.keepBranch);
        const pending = record.checkoutMarked ? interruptedRemoval(record, tip) : undefined;
        if (
          input.resume
            ? !pending || pending.deleteBranch !== input.deleteBranch
            : input.batchId && record.phase !== "ready"
        )
          throw unsafe();
        const { operation, gitDir } = await this.identity(record);
        if (gitDir !== checkout.registration.gitDir || !checkout.registration.current())
          throw unsafe();
        if (operation) throw operationInProgress(record.path, operation);
        const targets = await mergeTargets(record.repo, record.target);
        const { sameDepth } = this.checkBoundary(record, gitDir);
        const { status: merge, evidence } = await this.merged(record, tip, targets);
        if (!merge.merged || !evidence || !sameDepth()) throw unsafe();
        const paths = input.automatic ? await this.workspacePaths() : undefined;
        const occupied = () =>
          this.dependencyJobs.has(record.id) || this.options.activeInvocations(record).length !== 0;
        /** 登记、批次和自动清理的条件还都成立。都是同步的，放在动手前最后一步 */
        const allowed = (final = false) =>
          sameDepth() &&
          this.stillRegistered(record) &&
          access.managedCurrent() &&
          !access.protectsParent(gitDir) &&
          (!input.batchId || !!this.cleanupBatch(input.batchId)) &&
          (!paths || this.canAutoRemove(record, tip, gitDir, final ? undefined : paths));
        // 在申请目标锁前先确认文件状态，避免让耗时的合入计算、工作区解析阻塞主仓写入。
        // 申请期间也可能出现 .env 等 Git 默认可删的文件，拿到锁后连同当前登记再查一遍。
        const recheck = async (final = false) => {
          const changes = await this.changes(
            record.path,
            pending?.missing,
            final,
            "full",
            checkout,
          ).catch((error: unknown) => {
            if (automaticBatch)
              throw new CleanupDeferred(error instanceof Error ? error.message : String(error));
            throw error;
          });
          if ((await this.checkoutMarker(record, gitDir)) !== input.legacyCheckout)
            throw reviewLegacy(record);
          const kept =
            withLeftovers && changes.ignoredFiles.length
              ? await this.leftoversOf(record.path, changes)
              : undefined;
          if (withLeftovers && kept?.leftovers.confirmation !== input.leftovers)
            throw leftoversChanged();
          // 逐个核对文件可能要好几秒，动手前最后再看一眼。之后到 git worktree remove 之间不再等别的
          if (final && !(await this.settled(record, gitDir, changes, input.legacyCheckout)))
            throw unsafe();
          if (occupied() && automaticBatch) throw new CleanupDeferred();
          if (
            changes.dirty ||
            changes.untracked ||
            !changes.matches(record.branch, tip) ||
            (changes.ignoredFiles.length && !kept) ||
            occupied() ||
            !allowed()
          )
            throw unsafe();
          return { changes, kept };
        };
        await recheck();
        await refuseSubmodules(record, gitDir);
        let leftovers: WorktreeLeftovers | undefined;
        let result = await withVerifiedTarget(record, [evidence], async (held) => {
          let { changes, kept } = await recheck(true);
          if (!held()) throw unsafe();
          if (pending && changes.missingTracked.length) {
            // 只补回已核实缺失的路径。checkout-index 默认拒绝覆盖后来写入的文件。
            // 补回后重新检查，始终由普通 worktree remove 对改动再作最后把关。
            if (changes.missingTracked.some((file) => !file || file.includes("\uFFFD")))
              throw unsafe();
            await git(
              record.path,
              ["checkout-index", "--stdin", "-z"],
              changes.missingTracked.join("\0") + "\0",
            );
            ({ changes, kept } = await recheck(true));
            if (changes.missingTracked.length || !held()) throw unsafe();
          }
          leftovers = kept?.leftovers;
          const interrupted = () =>
            automaticBatch && occupied() ? new CleanupDeferred() : removalInterrupted(record.path);
          const ready = async () => {
            const same = await this.sameCheckout(record, gitDir, input.legacyCheckout);
            return () => {
              if (!same || occupied() || !allowed(true) || !held()) throw interrupted();
            };
          };
          // 所有复查通过才记为清理中，避免下轮把复查未通过的目录当成中断的清理继续删。
          // 上次删到一半的，缺的文件到这里都已经补齐，再停下就和没清理过一样。那以后又说要留着分支的，跟着改
          const resumed = input.resume && pending ? { ...pending, deleteBranch } : undefined;
          delete resumed?.missing;
          const removal = this.beginRemoval(
            record,
            pending ? "ready" : undefined,
            resumed ?? {
              roomId: record.roomId,
              branch: record.branch,
              headCommit: tip,
              deleteBranch,
              batchId: input.batchId ?? null,
              ...(input.legacyCheckout ? { legacyCheckout: input.legacyCheckout } : {}),
            },
          );
          await this.removeCheckout(
            { repo: record.repo, registration: checkout.registration },
            record.path,
            changes,
            kept?.reviewed,
            ready,
            removal.started,
            sameDepth,
          ).catch(removal.stopped);
          if (!deleteBranch)
            return {
              removed: true as const,
              ...(input.deleteBranch === false
                ? { branchDeleted: false }
                : branchWarning(
                    serverText("error.worktree.branchKept", { branch: record.branch }),
                  )),
            };
          return {
            removed: true as const,
            ...(held() && this.stillRegistered(record)
              ? await deleteVerifiedBranch(record, tip, access, gitDir, sameDepth)
              : branchWarning(serverText("error.worktree.identity", { path: record.path }))),
          };
        });
        // reftable 持锁时不能删任何分支。放开后再删一次，同一个事务里核对主分支没动过。
        if (deleteBranch && !result.branchDeleted && this.stillRegistered(record))
          result = {
            removed: true,
            ...afterBranchRetry(
              result,
              await deleteVerifiedBranch(record, tip, access, gitDir, sameDepth, [evidence]),
            ),
          };
        if (this.stillRegistered(record)) this.finishRemoval(record, false, result);
        // 提交号不在主分支上的分支删了就只能靠提交号找回；残留文件删了找不回来。两种都留个底
        if (leftovers || (result.branchDeleted && merge.mergeMethod !== "ancestor"))
          this.options.audit?.(
            zhText(
              serverText(result.branchDeleted ? "worktree.removed" : "worktree.removedKeptBranch", {
                path: record.path,
                branch: record.branch,
                commit: tip.slice(0, 12),
                files: leftovers?.files ?? 0,
              }),
            ),
            {
              roomId: record.roomId,
              agentName: record.agentName,
              worktreeId: record.id,
              branch: record.branch,
              headCommit: tip,
              ...(leftovers ? { leftovers: leftoverNames(leftovers) } : {}),
            },
          );
        return result;
      });
    });
  }

  private async checkPreviewEntry(record: ManagedWorktree) {
    const access = await this.checkoutAccess(record);
    if (access.managedRoutes.length || access.registrations.length || access.protectedRegistration)
      checkPrimaryEntry(access, record.path, (await this.identity(record)).gitDir);
    return access;
  }

  /** 「丢弃并删除」前给房主看：这条分支上有、目标分支上没有的提交 */
  async discardPreview(workspace: string, path: string): Promise<WorktreeDiscardPreview> {
    const repository = await worktreeRepository(workspace);
    const record = this.records(repository.repo).find((item) => item.path === path);
    if (!record)
      throw new HiveError(
        "WORKTREE_UNREGISTERED",
        serverText("error.worktree.unregistered", { path }),
      );
    const access = await this.checkPreviewEntry(record);
    const headCommit = await commit(record.repo, `refs/heads/${record.branch}`);
    const targets = await mergeTargets(record.repo, record.target);
    const [{ hashes, review, confirmation, history }, changes] = await Promise.all([
      this.discardScope(record, headCommit, targets, access),
      this.changes(record.path),
    ]);
    const kept = changes.ignoredFiles.length
      ? await this.leftoversOf(record.path, changes)
      : undefined;
    const details = await this.describeReview(record.repo, hashes, review);
    history.check();
    if (!access.managedCurrent()) throw manualContextChanged();
    return {
      headCommit,
      total: hashes.length,
      ...details,
      confirmation,
      ...(kept ? { leftovers: kept.leftovers } : {}),
    };
  }

  private async listCommits(
    repo: string,
    hashes: string[],
  ): Promise<WorktreeDiscardPreview["commits"]> {
    const listed = hashes.slice(0, DISCARD_PREVIEW_LIMIT);
    if (!listed.length) return [];
    const output = await git(
      repo,
      ["log", "--no-walk=unsorted", "--stdin", "--no-show-signature", "--format=%H%x1f%s%x1e"],
      `${listed.join("\n")}\n`,
    );
    return output
      .split("\x1e")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [hash = "", subject = ""] = entry.split("\x1f");
        return { hash, subject };
      });
  }

  private async describeReview(
    repo: string,
    hashes: string[],
    { remaining, unmatched, noNetChanges, unverified, unproven }: DiscardReview,
  ): Promise<
    Pick<
      WorktreeDiscardPreview,
      "commits" | "equivalent" | "unmatched" | "noNetChanges" | "unverified" | "unproven"
    >
  > {
    return {
      commits: await this.listCommits(repo, remaining),
      ...(remaining.length < hashes.length ? { equivalent: hashes.length - remaining.length } : {}),
      ...(unmatched ? { unmatched } : {}),
      ...(noNetChanges ? { noNetChanges } : {}),
      ...(unverified ? { unverified } : {}),
      ...(unproven ? { unproven } : {}),
    };
  }

  /**
   * 会丢的提交里真正要看的是哪些：主分支上有一模一样改动的先排除（改过提交时间、主分支改写过历史时会有一大批），
   * 剩下的再逐行核对它们碰过的文件。没能核对完就全部列出来，不说已经有了。
   * 房主照着这份结果决定删不删，所以结果也绑进确认凭据。
   */
  private async discardReview(
    record: RepositoryRef,
    targets: MergeTarget[],
    tip: string,
    hashes: string[],
  ): Promise<DiscardReview> {
    // 同一个提交，删不删分支时会丢的范围不一样，范围也要算进去
    const key = createHash("sha256")
      .update(JSON.stringify([record.repo, tip, targets, hashes]))
      .digest("hex");
    // 只取了最近一段历史的，核对不了。补全以后重新算，所以也不记住
    const before = this.history.fullHistoryVersion(record);
    if (!before) return { remaining: hashes, unverified: true };
    const known = this.discardReviews.get(key);
    if (known) return known;
    // 一次只采用同一个目标的结果。先看能否核实、待丢的提交还缺几笔；同分时优先
    // 选已包含更多共有提交的主线，最后才比缺行数。不能因另一条线缺零行就提前结束。
    const candidates: { review: DiscardReview; outside: number; lines: number }[] = [];
    try {
      const commits = [...new Set(targets.map((target) => target.commit))];
      const edits = await this.history.mergeEdits(record, tip, commits);
      const range = [tip, ...commits.map((commit) => `^${commit}`)];
      const merges = edits
        ? new Set(edits.keys())
        : new Set((await git(record.repo, ["rev-list", "--merges", ...range, "--"])).split("\n"));
      const unique = new Set(hashes);
      for (const commit of commits) {
        const target = targets.find((item) => item.commit === commit)!;
        const missing = await this.history.missing(record, tip, target.commit);
        // hashes 已排除本地或远端有的提交。单独比一条线时，不能把另一条线上
        // 已经有的提交又拿来逐行比较，否则会把不在待丢清单里的文件也算进去。
        const remaining = missing
          ? hashes.filter((hash) => merges.has(hash) || missing.commits.has(hash))
          : hashes;
        const outside = missing
          ? [...missing.commits.keys()].filter((hash) => !unique.has(hash)).length
          : 0;
        const files =
          edits && missing
            ? remaining.flatMap((hash) => [
                ...(edits.get(hash) ?? []),
                ...(missing.commits.get(hash) ?? []),
              ])
            : undefined;
        // 有多个目标又无法限定文件时，整条线的比较可能混入另一目标已有的文件。
        const result =
          files || commits.length === 1
            ? await unmatchedOnTarget(record.repo, target, tip, worktreeGit, files)
            : undefined;
        const review: DiscardReview = { remaining };
        if (!missing) review.unverified = true;
        else if ((missing.unproven || outside > 0) && !remaining.length) review.unproven = true;
        if (result === "noNetChanges") review.noNetChanges = target.name;
        else if (result) review.unmatched = result;
        candidates.push({
          review,
          outside,
          lines: result === "noNetChanges" ? 0 : (result?.total ?? Number.MAX_SAFE_INTEGER),
        });
      }
    } catch {
      // git 太慢或对象缺失：照旧列出全部提交，由房主自己判断。不记住，下次重新算
      return { remaining: hashes, unverified: true };
    }
    if (before !== this.history.fullHistoryVersion(record))
      return { remaining: hashes, unverified: true };
    const [best] = candidates.sort(
      (a, b) =>
        Number(!!a.review.unverified) - Number(!!b.review.unverified) ||
        a.review.remaining.length - b.review.remaining.length ||
        a.outside - b.outside ||
        a.lines - b.lines,
    );
    if (!best) return { remaining: hashes, unverified: true };
    const { review } = best;
    if (this.discardReviews.size >= DISCARD_REVIEW_LIMIT)
      this.discardReviews.delete(this.discardReviews.keys().next().value!);
    this.discardReviews.set(key, review);
    return review;
  }

  /** 清理前给房主看的残留文件清单 */
  async leftoversPreview(workspace: string, path: string): Promise<WorktreeLeftoversPreview> {
    const repository = await worktreeRepository(workspace);
    const record = this.records(repository.repo).find((item) => item.path === path);
    if (!record)
      throw new HiveError(
        "WORKTREE_UNREGISTERED",
        serverText("error.worktree.unregistered", { path }),
      );
    const access = await this.checkPreviewEntry(record);
    const headCommit = await commit(record.repo, `refs/heads/${record.branch}`);
    const changes = await this.changes(record.path);
    const { leftovers } = await this.leftoversOf(record.path, changes);
    await this.managedBoundary(record);
    if (!access.managedCurrent()) throw manualContextChanged();
    return { headCommit, leftovers };
  }

  /** 有别的 Git 仓库、文件多到没法逐个核对、或者正在变化时直接报错：不能靠一句确认就删 */
  private async leftoversOf(
    directory: string,
    { ignoredFiles }: { ignoredFiles: string[] },
  ): Promise<{ leftovers: WorktreeLeftovers; reviewed: ReviewedFiles }> {
    const scan = await scanLeftovers(directory, ignoredFiles);
    if (scan.ok) return scan;
    const texts = {
      repository: "error.worktree.leftoverRepository",
      tooMany: "error.worktree.leftoverTooMany",
      changing: "error.worktree.leftoverChanging",
    } as const;
    throw new HiveError(
      "WORKTREE_UNSAFE",
      serverText(texts[scan.reason], { path: path.join(directory, scan.path) }),
    );
  }

  /**
   * 动手删之前的最后一眼：耗时的核对都做完以后，再确认这期间文件、提交和目录身份都没变。
   * 占用和登记不用等，由调用方紧接着同步检查
   */
  private async settled(
    record: ManagedWorktree,
    gitDir: string,
    changes: { settled: () => Promise<boolean> },
    legacyCheckout: string | undefined,
  ): Promise<boolean> {
    const [files, checkout] = await Promise.all([
      changes.settled(),
      this.sameCheckout(record, gitDir, legacyCheckout),
    ]);
    return files && checkout;
  }

  /** 还是核对过的那个目录，也没有变基、合并做到一半 */
  private async sameCheckout(
    record: ManagedWorktree,
    gitDir: string,
    legacyCheckout: string | undefined,
  ): Promise<boolean> {
    const [marker, operation] = await Promise.all([
      this.checkoutMarker(record, gitDir),
      gitOperation(gitDir),
    ]);
    return marker === legacyCheckout && !operation;
  }

  /**
   * 登记清理的进度。先只删忽略文件，目录照常能用，停下来（包括 Server 退出）就回到 back，刚接手它的任务能开工。
   * 要让 git 删目录了（started）才记下 pendingRemoval，Server 这时退出，目录要是已经整个没了就能核销。
   * 删到一半停下的（stopped），一起记下缺了哪些文件：下次缺的还是那些，才能补回来接着删。没来得及记的
   * 说不清是谁删的，不能补回来，也不能接着删。丢弃没有 pendingRemoval，删到一半的要房主重新确认。
   * 要连分支一起删的，之前「保留分支」的选择到 started 才作废；git 报错、什么都没删成的，选择还算数。
   * started 以后 Server 整个退出的来不及恢复：重启后照这一次选的接着做
   */
  private beginRemoval(
    record: ManagedWorktree,
    back: "ready" | "error" = record.phase === "ready" ? "ready" : "error",
    pendingRemoval?: ManagedWorktree["pendingRemoval"],
  ): { started: () => void; stopped: (error: unknown) => never } {
    const { discardFailed, keepBranch } = record;
    let begun = false;
    delete record.pendingRemoval;
    record.phase = "removing";
    record.clearing = back;
    this.save(record);
    return {
      started: () => {
        begun = true;
        delete record.clearing;
        delete record.discardFailed;
        if (pendingRemoval) record.pendingRemoval = pendingRemoval;
        if (pendingRemoval?.deleteBranch) delete record.keepBranch;
        this.save(record);
      },
      stopped: (error) => {
        const missing = error instanceof RemovalHalfway ? error.missing : undefined;
        if (!begun) this.stopClearing(record.id);
        else if (this.stillRegistered(record)) {
          if (error instanceof RemovalInterrupted) {
            record.phase = back;
            delete record.pendingRemoval;
            if (discardFailed) record.discardFailed = discardFailed;
          } else {
            record.phase = "error";
            if (!pendingRemoval) record.discardFailed = true;
            else if (missing) record.pendingRemoval = { ...pendingRemoval, missing };
          }
          // 看到 git 真的删了文件，才算照新的决定做了
          if (keepBranch && !missing) record.keepBranch = keepBranch;
          this.save(record);
        }
        throw error;
      },
    };
  }

  /** 只删了忽略文件就停下的，回到清理之前的阶段。以库里最新的登记为准：这期间可能改过名、换了房间 */
  private stopClearing(id: string): void {
    const row = this.options.database
      .connection()
      .prepare("SELECT record FROM managed_worktrees WHERE id = ?")
      .get(id) as { record: string } | undefined;
    const record = row && managedWorktreeSchema.parse(JSON.parse(row.record));
    if (!record?.clearing) return;
    record.phase = record.clearing;
    delete record.clearing;
    this.save(record);
  }

  /** 保护 Git 读取浅克隆历史的整条路径，包含移除工作树时 Git 会一起清掉的私有登记。 */
  private checkBoundary(
    record: RepositoryRef,
    gitDir?: string,
    snapshot = this.history.snapshot(record),
  ) {
    const guard = snapshot.guard(record.path, gitDir);
    const sameDepth = () =>
      this.history.shallowBoundary(record) === snapshot.boundary && !!guard?.();
    if (!guard || (snapshot.linked && !sameDepth()))
      throw new HiveError(
        "WORKTREE_UNSAFE",
        serverText("error.worktree.shallowBoundary", { path: record.path }),
      );
    return { boundary: snapshot.boundary, version: snapshot.version, sameDepth };
  }

  /** 浅克隆边界经过软链时，再向 Git 核实它和本次确认绑定的是同一份登记。 */
  private async managedBoundary(record: ManagedWorktree, expectedGitDir?: string) {
    const snapshot = this.history.snapshot(record);
    const gitDir = snapshot.linked ? (await this.identity(record)).gitDir : expectedGitDir;
    if (expectedGitDir && expectedGitDir !== gitDir)
      throw new WorktreeIdentityError(serverText("error.worktree.identity", { path: record.path }));
    return this.checkBoundary(record, gitDir, snapshot);
  }

  /** 从列提交之前就记下历史边界。读取期间截短再补全也要重新预览；动手时再同步核对深度。
   * Git 锁引用、删目录时也会改动公共目录，因此跨操作只核对 shallow 本身。 */
  private reviewHistory(
    repository: RepositoryRef,
    manual: boolean,
    { boundary, version, sameDepth }: ReturnType<WorktreeManager["checkBoundary"]>,
    registration: ReturnType<typeof pinRegistration>,
  ) {
    const check = () => {
      if (
        this.history.snapshot(repository).version !== version ||
        !sameDepth() ||
        !registration.current()
      )
        throw new HiveError(
          "WORKTREE_UNSAFE",
          serverText(manual ? "error.worktree.manualChanged" : "error.worktree.discardChanged", {
            path: repository.path,
          }),
        );
    };
    return { boundary, check, sameDepth };
  }

  /**
   * 丢弃会丢掉哪些提交，以及对应的确认凭据。绑定提交清单，也绑定给房主看的核对结果：
   * 主分支退回去以后，原来说「主分支上有一模一样的」那些就真的会丢，提交清单却看不出变化。
   * 不绑定主分支的提交号，主分支照常前进、结果没变时，房主看过的确认仍然有效。
   * 即使终点相同，进入工作区的路径发生变化也需要重新确认。
   * 也绑定「保留分支」：丢弃会连分支一起删，打开确认框以后又有人选了保留，就要重新看一遍。
   */
  private async discardScope(
    record: ManagedWorktree,
    tip: string,
    targets: MergeTarget[],
    access: CheckoutAccess,
    checkout = pinCheckout(record.path, record.commonDir),
  ) {
    if (!checkout)
      throw new WorktreeIdentityError(serverText("error.worktree.identity", { path: record.path }));
    const { registration } = checkout;
    const history = this.reviewHistory(
      record,
      false,
      await this.managedBoundary(record, registration.gitDir),
      registration,
    );
    const hashes = (
      await git(record.repo, [
        "rev-list",
        tip,
        "--not",
        ...targets.map((target) => target.commit),
        "--",
      ])
    )
      .split("\n")
      .filter(Boolean);
    const review = await this.discardReview(record, targets, tip, hashes);
    history.check();
    const confirmation = createHash("sha256")
      .update(
        JSON.stringify([
          record.id,
          record.branch,
          registration.key,
          record.discardRevision ?? null,
          access.routes,
          access.aliases(record.path),
          record.keepBranch ?? null,
          tip,
          hashes,
          review.remaining,
          history.boundary ?? null,
          review.unmatched ?? null,
          review.noNetChanges ?? null,
          review.unverified ?? null,
          review.unproven ?? null,
        ]),
      )
      .digest("hex");
    return { hashes, review, confirmation, history };
  }

  /**
   * 房主确认后丢弃一条尚未合入的任务线：目录和分支一起删（合入前被变基、git 认不出已合入的
   * 也能清掉）。只在目录干净、没有任务占用、分支还停在房主看到的那个提交时才删；丢掉的提交号写进审计日志
   */
  async discard(
    workspace: string,
    input: {
      path: string;
      expectedCommit: string;
      by: string;
      confirmation: string | undefined;
      expected?: ManagedWorktree;
      legacyCheckout?: string | undefined;
      /** 看过的残留文件清单的凭据；目录里有忽略文件时必须对得上 */
      leftovers?: string | undefined;
    },
  ): Promise<RemovalResult & { discarded: string[] }> {
    this.assertWritable();
    const repository = await worktreeRepository(workspace);
    const access = await this.checkoutAccess(repository);
    // 逐行核对可能要几秒，先在写锁外算好记住，别让选任务目录的任务排在后面等
    await mergeTargets(repository.repo, repository.target)
      .then(async (targets) => {
        const record = this.records(repository.repo).find((item) => item.path === input.path);
        if (record) await this.discardScope(record, input.expectedCommit, targets, access);
      })
      .catch(() => undefined);
    return this.serial(repository.repo, "discard", async () => {
      const record = this.records(repository.repo).find((item) => item.path === input.path);
      if (!record)
        throw new HiveError(
          "WORKTREE_UNREGISTERED",
          serverText("error.worktree.unregistered", { path: input.path }),
        );
      const unsafe = () =>
        new HiveError(
          "WORKTREE_UNSAFE",
          serverText("error.worktree.discardUnsafe", { path: record.path }),
        );
      const changed = () =>
        new HiveError(
          "WORKTREE_UNSAFE",
          serverText("error.worktree.discardChanged", { path: record.path }),
        );
      return this.writing(record.id, async () => {
        if (input.expected && !isDeepStrictEqual(input.expected, record)) throw unsafe();
        const checkout = pinCheckout(record.path, record.commonDir);
        const status = await this.status(record, repository.target, undefined, access);
        if (status.operation) throw operationInProgress(record.path, status.operation);
        if (!checkout || !status.discardable || status.headCommit !== input.expectedCommit)
          throw unsafe();
        if (
          !record.checkoutMarked &&
          (!input.expected ||
            !input.legacyCheckout ||
            input.legacyCheckout !== status.legacyCheckout)
        )
          throw reviewLegacy(record);
        const tip = input.expectedCommit;
        const targets = await mergeTargets(record.repo, record.target);
        const {
          hashes: discarded,
          confirmation,
          history,
        } = await this.discardScope(record, tip, targets, access, checkout);
        history.check();
        if (input.confirmation !== confirmation) throw changed();
        const { operation, gitDir } = await this.identity(record);
        if (gitDir !== checkout.registration.gitDir || !checkout.registration.current())
          throw changed();
        if (operation) throw operationInProgress(record.path, operation);
        const changes = await this.changes(record.path, undefined, true, "full", checkout);
        const kept = changes.ignoredFiles.length
          ? await this.leftoversOf(record.path, changes)
          : undefined;
        const leftovers = kept?.leftovers;
        if (leftovers?.confirmation !== input.leftovers) throw leftoversChanged();
        if ((await this.checkoutMarker(record, gitDir)) !== input.legacyCheckout)
          throw reviewLegacy(record);
        const idle = () =>
          this.stillRegistered(record) &&
          access.managedCurrent() &&
          !access.protectsParent(gitDir) &&
          !this.dependencyJobs.has(record.id) &&
          this.options.activeInvocations(record).length === 0;
        if (changes.dirty || changes.untracked || !changes.matches(record.branch, tip) || !idle())
          throw unsafe();
        await refuseSubmodules(record, gitDir);
        const deleteBranch = async (unlocked?: MergeTarget[]) =>
          this.stillRegistered(record)
            ? deleteVerifiedBranch(record, tip, access, gitDir, history.sameDepth, unlocked)
            : branchWarning(serverText("error.worktree.identity", { path: record.path }));
        // 核对范围之后主分支还可能回退，那样会多丢没预览过的提交。锁住它再删，锁不住就什么都不删。
        let result = await withVerifiedTarget(
          record,
          targets,
          async (held): Promise<BranchResult> => {
            if (!(await this.settled(record, gitDir, changes, input.legacyCheckout)) || !idle())
              throw unsafe();
            if (!held() || !history.sameDepth()) throw changed();
            const ready = async () => {
              const same = await this.sameCheckout(record, gitDir, input.legacyCheckout);
              return () => {
                if (!same || !idle() || !held() || !history.sameDepth())
                  throw removalInterrupted(record.path);
              };
            };
            record.discardRevision = randomUUID();
            const removal = this.beginRemoval(record);
            await this.removeCheckout(
              { repo: record.repo, registration: checkout.registration },
              record.path,
              changes,
              kept?.reviewed,
              ready,
              removal.started,
              history.sameDepth,
            ).catch(removal.stopped);
            return held() ? deleteBranch() : { branchDeleted: false };
          },
        ).catch((error: unknown) => {
          throw error instanceof TargetUnavailable ? changed() : error;
        });
        // reftable 持锁时不能删任何分支。放开后再删一次，同一个事务里核对主分支没动过。
        if (!result.branchDeleted) result = afterBranchRetry(result, await deleteBranch(targets));
        if (!result.branchDeleted && !result.branchError && !result.branchErrorText)
          result = branchWarning(
            serverText("error.worktree.branchRetained", { branch: record.branch }),
          );
        if (this.stillRegistered(record)) this.finishRemoval(record);
        this.options.audit?.(
          zhText(
            serverText("worktree.discarded", {
              by: input.by,
              path: record.path,
              branch: record.branch,
              count: discarded.length,
            }),
          ),
          {
            roomId: record.roomId,
            agentName: record.agentName,
            worktreeId: record.id,
            branch: record.branch,
            headCommit: tip,
            by: input.by,
            discardedCommits: discarded.join(","),
            ...(leftovers ? { leftovers: leftoverNames(leftovers) } : {}),
          },
        );
        return {
          removed: true,
          ...result,
          discarded,
        };
      });
    });
  }

  /**
   * 远端主分支（origin/main）的情况。refresh 时先取一次最新的，只动这一条远端跟踪分支；连不上就用本机上次取到的。
   * 没有远端主分支、或者它是符号引用时返回 undefined，只看本机主分支。
   */
  async remote(
    workspace: string,
    refresh = false,
  ): Promise<{ name: string; checkedAt?: string; failed?: true } | undefined> {
    const repository = await worktreeRepository(workspace);
    const { ref, name } = targetRefs(repository.target)[0]!;
    if (!(await readRefs(repository.repo, [ref])).has(ref)) return undefined;
    let state = this.remotes.get(repository.commonDir);
    if (!state) this.remotes.set(repository.commonDir, (state = {}));
    if (refresh && !this.options.readOnly && !this.closed) {
      const current = state;
      current.running ??= fetchTarget(repository.repo, repository.target, ref).then((ok) => {
        delete current.running;
        if (ok) {
          current.checkedAt = new Date().toISOString();
          delete current.failed;
        } else current.failed = true;
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        current.running,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, REMOTE_WAIT_MS);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    return {
      name,
      ...(state.checkedAt ? { checkedAt: state.checkedAt } : {}),
      ...(state.failed ? { failed: true as const } : {}),
    };
  }

  /** 房间工作区可能是软链、仓库子目录或另一个工作树。每次都从工作区找主仓库，核对实际目录。 */
  private async manualContext(
    room: ManualRoom,
    expected: ManualWorktreeListRequest,
    original?: ManualOrigin,
  ) {
    const { roomId, roomCreatedAt, workspace } = room;
    if (expected.roomCreatedAt !== roomCreatedAt || expected.workspace !== workspace)
      throw manualContextChanged();
    try {
      // 首次执行 Git 前就固定工作区版本和沿途目录。收尾只复核，不能用新版本覆盖原值。
      const revision = original
        ? original.revision
        : this.options.database.manualWorkspaceRevision(roomId);
      const checkout = original ? original.checkout : manualWorkspace(workspace);
      const root = checkout.folders.at(-1)!.real;
      const repository = await worktreeRepository(workspace);
      if (checkout.common.real !== repository.commonDir) throw manualContextChanged();
      const access = await this.checkoutAccess(repository, root);
      const panel = await manualPanelCheckout(repository, checkout.folders[0]!.real, root, access);
      const repositoryId = createHash("sha256")
        .update(
          JSON.stringify([roomId, roomCreatedAt, workspace, revision, checkout, panel.snapshot]),
        )
        .digest("hex");
      const context = {
        roomId,
        roomCreatedAt,
        workspace,
        repo: panel.snapshot.main.real,
        repositoryId,
      };
      const origin = { revision, checkout, context, panel };
      if (
        (expected.repositoryId !== undefined && expected.repositoryId !== repositoryId) ||
        !this.sameManualRoom(origin) ||
        (original && !original.panel.current())
      )
        throw manualContextChanged();
      return { repository, context, origin };
    } catch (error) {
      if (error instanceof HiveError && error.code === "WORKTREE_GIT_LIMIT") throw error;
      throw manualContextChanged();
    }
  }

  async manualList(
    room: ManualRoom,
    expected: ManualWorktreeListRequest,
  ): Promise<ManualWorktreeList> {
    const { repository, context, origin } = await this.manualContext(room, expected);
    if (expected.checkOnly) return { context };
    try {
      const worktrees = await this.manualRows(repository, expected.fresh, origin);
      return { context, worktrees };
    } finally {
      // 迁移可能让扫描本身报错。即使没拿到清单，也要让旧面板知道仓库已变。
      await this.manualContext(room, context, origin);
    }
  }

  /** 仓库里不是 Hive 建的工作树。只读，不登记、不接管；目录已经不在的不列 */
  async manual(workspace: string, options: { fresh?: boolean } = {}): Promise<ManualWorktree[]> {
    return this.manualRows(await worktreeRepository(workspace), options.fresh);
  }

  private async manualRows(repository: Repository, fresh?: boolean, room?: ManualOrigin) {
    const context = room?.context;
    const access = room?.panel.access ?? (await this.checkoutAccess(repository));
    const configured = this.configuredDirectories();
    if (context) configured.push(context.repo);
    const [items, targets, resolved, shallow] = await Promise.all([
      this.manualCheckouts(repository),
      mergeTargets(repository.repo, repository.target),
      Promise.all(configured.map(workspacePath)),
      this.history.snapshot(repository).listKey,
    ]);
    const occupied = manualOccupancy(access, resolved);
    const statuses: ManualWorktree[] = [];
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const index = next++;
        const item = items[index]!;
        const status = await this.manualStatus(repository, item, targets, shallow, fresh, context);
        statuses[index] = occupied(item)
          ? { ...status, blocked: "workspace", removable: false }
          : status;
      }
    };
    await Promise.all(Array.from({ length: Math.min(STATUS_CONCURRENCY, items.length) }, worker));
    const present = new Set(items.map((item) => item.path));
    for (const key of this.manualCache.keys())
      if (!present.has(key) && containsWorkspace(path.dirname(repository.repo), key))
        this.manualCache.delete(key);
    if (!room && !access.current()) throw manualContextChanged();
    return statuses;
  }

  private async manualStatus(
    repository: Repository,
    item: ManualCheckout,
    targets: MergeTarget[],
    shallow: string | undefined,
    fresh = false,
    context?: ManualWorktreeContext,
  ): Promise<ManualWorktree> {
    const fingerprint = JSON.stringify([context?.repositoryId, item, targets, shallow]);
    if (!fresh) {
      // 正在刷新的话，等新的，不拿之前的
      const pending = this.manualInflight.get(item.path);
      if (pending?.fingerprint === fingerprint) return pending.status;
      const cached = this.manualCache.get(item.path);
      const ttl = this.options.statusCacheMs ?? 60_000;
      if (cached?.fingerprint === fingerprint && Date.now() - cached.at < ttl) return cached.status;
    }
    // 点「刷新」要看现在的样子，早先开始的那次可能已经看过去了，所以另核对一次，后来的都等这一次
    const running = {
      status: this.inspectManual(repository, item, targets, context?.repo),
      fingerprint,
    };
    this.manualInflight.set(item.path, running);
    try {
      const status = await running.status;
      if (this.manualInflight.get(item.path) === running)
        this.manualCache.set(item.path, { status, at: Date.now(), fingerprint });
      return status;
    } finally {
      if (this.manualInflight.get(item.path) === running) this.manualInflight.delete(item.path);
    }
  }

  /** 列表即使命中缓存，也要分辨 Git 已展开为同一路径的反向登记。 */
  private async manualRegistration(directory: string, listed: string) {
    let id: string | undefined;
    try {
      const dotGit = path.join(directory, ".git");
      const { real: own } = readManualLink(dotGit, "gitdir: ");
      id = await readFile(path.join(own, "superhive-id"), "utf8").catch(() => undefined);
      const back = manualLink(path.join(own, "gitdir"), dotGit);
      checkBackDirectory(own, back.target, directory, listed);
      return { id, gitDir: own, backId: back.id };
    } catch {
      return { id, gitDir: undefined, backId: undefined };
    }
  }

  private async manualCheckouts(repository: Repository): Promise<ManualCheckout[]> {
    // 第一个永远是主工作区。登记的都是真实路径，手工建的可能带着软链，两种写法都比
    const [, ...linked] = await checkouts(repository.repo);
    const present = await Promise.all(
      linked.map(async (item) => {
        const real = await realpath(item.listed).catch(() => undefined);
        // 任务目录被 git worktree move 挪走后路径对不上，建目录时写的标记还在
        const registration = real ? await this.manualRegistration(real, item.listed) : undefined;
        return {
          item,
          real,
          id: registration?.id,
          gitDir: registration?.gitDir,
          backId: registration?.backId,
        };
      }),
    );
    const records = this.records(repository.repo);
    const paths = new Set(records.map((record) => record.path));
    const branches = new Set(records.map((record) => foldName(record.branch)));
    const ids = new Set(this.allRecords().map((record) => record.id));
    return present.flatMap(({ item, real, id, gitDir, backId }) =>
      real &&
      !paths.has(real) &&
      !paths.has(item.listed) &&
      !paths.has(item.path) &&
      !(id && ids.has(id)) &&
      !(item.branch && branches.has(foldName(item.branch)))
        ? // 有 Hive 的标记却不在这里的登记里：可能是另一个 Hive 建的，占用情况这边看不到
          [{ ...item, path: real, gitDir, backId, ...(id ? { otherHive: true as const } : {}) }]
        : [],
    );
  }

  private checkoutAccess(repository: Pick<Repository, "repo" | "commonDir">, root?: string) {
    return readCheckoutAccess(repository, () => this.configuredDirectories(), root);
  }

  /** 各房间（含归档的）和本机 Agent 设置的工作目录，原样 */
  private configuredDirectories(): string[] {
    return [
      ...this.options.database.listRoomWorkspaces(true).map((room) => room.workspace),
      ...(this.options.agentDirectories?.() ?? []),
    ];
  }

  /** 既要是 Git 当前认的工作树，也要和主工作区、私有 gitdir 的记录互相指回去。 */
  private async manualIdentity(
    repository: Repository,
    { path: directory, listed, gitDir: original, backId }: ManualCheckout,
  ) {
    try {
      if (!backId || !(await lstat(path.join(directory, ".git"))).isFile())
        throw new Error("Invalid gitfile");
      const [common, own, top, format, extra] = gitLines(
        await git(directory, [
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
          "--git-dir",
          "--show-toplevel",
          "--show-ref-format",
        ]),
      );
      if (
        !common ||
        !own ||
        !top ||
        !format ||
        extra !== undefined ||
        (await realpath(common)) !== repository.commonDir
      )
        throw new Error("Unexpected worktree repository");
      const gitDir = await realpath(own);
      const instance = manualInstance(repository, directory, gitDir, listed);
      if (
        gitDir !== original ||
        instance.back.id !== backId ||
        (await realpath(top)) !== instance.root.real
      )
        throw new Error("Unexpected worktree root");
      return { gitDir, instance, format, operation: (await gitOperation(gitDir))?.kind };
    } catch (error) {
      if (error instanceof HiveError && error.code === "WORKTREE_GIT_LIMIT") throw error;
      throw new WorktreeIdentityError(serverText("error.worktree.identity", { path: directory }));
    }
  }

  private sameManualRoom(origin: ManualOrigin | undefined, removed?: string) {
    if (!origin) return true;
    const { roomId, roomCreatedAt, workspace } = origin.context;
    const current = this.options.database.getRoom(roomId);
    return (
      current?.createdAt === roomCreatedAt &&
      current.workspace === workspace &&
      this.options.database.manualWorkspaceRevision(roomId) === origin.revision &&
      isDeepStrictEqual(manualWorkspace(workspace), origin.checkout) &&
      origin.panel.current(removed)
    );
  }

  private async inspectManual(
    repository: Repository,
    item: ManualCheckout,
    targets: MergeTarget[],
    manualMain?: string,
  ): Promise<ManualWorktree> {
    const base = {
      path: item.path,
      ...(item.branch ? { branch: item.branch } : {}),
      ...(item.head ? { headCommit: item.head } : {}),
      ...(item.locked ? { blocked: "locked" as const } : {}),
      ...(item.otherHive ? { otherHive: true as const } : {}),
    };
    try {
      if (!item.head) throw new Error("No commit is checked out");
      const { gitDir, operation } = await this.manualIdentity(repository, item);
      const { dirty, untracked, hidden, ignoredFiles, deepScan } = await this.changes(
        item.path,
        undefined,
        false,
        "deferred",
        undefined,
        manualMain,
      );
      const { status: merged } = await this.merged(
        { ...repository, path: item.path, branch: item.branch },
        item.head,
        targets,
      );
      // 见 inspect()：只在可能要一键删的时候才整个看
      if (merged.merged && !dirty && !untracked && !operation)
        append(ignoredFiles, await deepScan());
      // 每次提交、切换分支都会追加这个文件；index 会被 git status 顺手改，不能用
      const activeAt = await lstat(path.join(gitDir, "logs", "HEAD")).then(
        (info) => info.mtime.toISOString(),
        () => undefined,
      );
      this.checkBoundary({ ...repository, path: item.path }, gitDir);
      return {
        ...base,
        dirty,
        untracked,
        ...(hidden ? { hidden } : {}),
        ignored: ignoredFiles.length > 0,
        ...merged,
        ...(operation ? { operation } : {}),
        ...(activeAt ? { activeAt } : {}),
        removable: !item.locked && !operation && !dirty && !untracked,
      };
    } catch (error) {
      return {
        ...base,
        dirty: false,
        untracked: false,
        ignored: false,
        merged: false,
        removable: false,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof HiveError && error.text ? { errorText: error.text } : {}),
      };
    }
  }

  /** 预览和删除前（removing）各算一遍：目录、分支、提交、会丢什么、分支留不留、残留文件，都绑进同一个凭据 */
  private async manualScope(
    repository: Repository,
    directory: string,
    access: CheckoutAccess,
    room?: ManualOrigin,
    removing = false,
  ) {
    const checkout = pinCheckout(directory, repository.commonDir);
    const [item, duplicate] = (await this.manualCheckouts(repository)).filter(
      (entry) => entry.path === directory,
    );
    if (!item?.head)
      throw new HiveError(
        "WORKTREE_UNREGISTERED",
        serverText("error.worktree.manualGone", { path: directory }),
      );
    if (!checkout)
      throw new WorktreeIdentityError(serverText("error.worktree.identity", { path: directory }));
    const head = item.head;
    const { gitDir, instance, format, operation } = await this.manualIdentity(repository, item);
    const { registration } = checkout;
    if (gitDir !== registration.gitDir || !registration.current())
      throw new WorktreeIdentityError(serverText("error.worktree.identity", { path: directory }));
    if (operation) throw operationInProgress(directory, operation);
    const changes = await this.changes(
      directory,
      undefined,
      removing ? "manual" : false,
      "full",
      checkout,
      room?.context.repo,
    );
    if (
      duplicate ||
      (room && !isDeepStrictEqual(room.panel.snapshot.identity, instance.repository)) ||
      !changes.matches(item.branch ?? "(detached)", head)
    )
      throw new WorktreeIdentityError(serverText("error.worktree.identity", { path: directory }));
    const occupied = manualOccupancy(access, this.configuredDirectories().map(workspacePathNow));
    if (
      item.locked ||
      changes.dirty ||
      changes.untracked ||
      !access.current() ||
      (room && containsWorkspace(instance.root.real, room.context.repo)) ||
      occupied(item)
    )
      throw new HiveError(
        "WORKTREE_UNSAFE",
        serverText("error.worktree.manualUnsafe", { path: directory }),
      );
    await refuseSubmodules({ path: directory }, gitDir);
    const targets = await mergeTargets(repository.repo, repository.target);
    const ref = { ...repository, path: directory, branch: item.branch };
    const history = this.reviewHistory(ref, true, this.checkBoundary(ref, gitDir), registration);
    const { status: merge } = await this.merged(ref, head, targets);
    // 主分支也可能检出在别的目录里：目录可以删，分支不能动
    const branchKept =
      !!item.branch &&
      isProtected(await protectedBranches(repository.repo, repository.target), item.branch);
    const deletesBranch = Boolean(item.branch) && !branchKept;
    // 主分支上没有的提交，删了就找不回来
    let hashes = (
      await git(repository.repo, [
        "rev-list",
        head,
        "--not",
        ...targets.map((target) => target.commit),
        "--",
      ])
    )
      .split("\n")
      .filter(Boolean);
    // 只删目录、不删分支时，别的分支上有就还在。删之前锁住那一条：它没了，提交也就跟着没了
    const holder =
      hashes.length && !deletesBranch ? await this.holder(repository.repo, head) : undefined;
    if (holder) hashes = [];
    const locks = holder ? [...targets, holder] : targets;
    const lockedRefs = new Set(locks.map(({ ref }) => ref));
    // 主分支可能是符号引用。Git 会连它的实际分支一起锁住，不能在同一事务里重复锁 HEAD。
    const aliases = await git(repository.repo, [
      "for-each-ref",
      "--format=%(symref)",
      ...lockedRefs,
    ]);
    for (const name of aliases.split("\n")) if (name) lockedRefs.add(name);
    const checkedOut = item.branch && `refs/heads/${item.branch}`;
    const verifyHead = checkedOut && lockedRefs.has(checkedOut) ? undefined : head;
    if (checkedOut) lockedRefs.add(checkedOut);
    let storage: ManualRefStore;
    try {
      storage = manualRefStore(repository.commonDir, gitDir, format, [...lockedRefs]);
    } catch {
      throw new WorktreeIdentityError(serverText("error.worktree.identity", { path: directory }));
    }
    // 已合入的、或者提交在别的分支上还有的，没什么会丢，不用列
    const review: DiscardReview =
      merge.merged || !hashes.length
        ? { remaining: [] }
        : await this.discardReview(ref, targets, head, hashes);
    const kept = changes.ignoredFiles.length
      ? await this.leftoversOf(directory, changes)
      : undefined;
    history.check();
    const confirmation = createHash("sha256")
      .update(
        JSON.stringify([
          directory,
          item.listed,
          room?.context ?? null,
          access.routes,
          access.aliases(directory),
          instance,
          registration.key,
          storage.identity,
          item.branch ?? null,
          item.otherHive ?? null,
          branchKept,
          head,
          merge.merged,
          hashes,
          review.remaining,
          history.boundary ?? null,
          review.unmatched ?? null,
          review.noNetChanges ?? null,
          review.unverified ?? null,
          review.unproven ?? null,
          kept?.leftovers.confirmation ?? null,
        ]),
      )
      .digest("hex");
    return {
      item,
      room,
      access,
      head,
      instance,
      registration,
      history,
      storage,
      locks,
      checkoutLock: { gitDir, verifyHead },
      targets,
      merge,
      branchKept,
      hashes,
      review,
      changes,
      leftovers: kept?.leftovers,
      reviewed: kept?.reviewed,
      confirmation,
    };
  }

  /** 哪条分支（先找远端的，锁住它不耽误别人在本机提交）带着这个提交。符号引用自己不存提交，不算 */
  private async holder(repo: string, head: string): Promise<MergeTarget | undefined> {
    const output = await git(repo, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)",
      "--contains",
      head,
      "refs/remotes/",
      "refs/heads/",
    ]);
    const found = output
      .split("\n")
      .filter((line) => line && !line.includes("\uFFFD"))
      .map((line) => line.split("\0"))
      .filter(([, , symref]) => !symref)
      .map(([ref = "", commit = ""]) => ({ ref, name: ref, commit }));
    return found.find(({ ref }) => ref.startsWith("refs/remotes/")) ?? found[0];
  }

  /**
   * 还是核对过的那个目录、那个提交，也没有别人在用。要等的先查，返回最后同步比一次的那一步：
   * 设置刚改过的也算有变化
   */
  private async manualUnchanged(
    repository: Repository,
    { item, instance, room, storage, access }: Awaited<ReturnType<WorktreeManager["manualScope"]>>,
  ): Promise<() => boolean> {
    const configured = this.configuredDirectories();
    const [listed, identity] = await Promise.all([
      this.manualCheckouts(repository),
      this.manualIdentity(repository, item).catch(() => undefined),
    ]);
    const same =
      isDeepStrictEqual(
        listed.filter((entry) => entry.path === item.path),
        [item],
      ) &&
      identity !== undefined &&
      identity.format === storage.format &&
      isDeepStrictEqual(identity.instance, instance) &&
      !identity.operation;
    return () => {
      try {
        storage.checkCheckout();
        const occupied = manualOccupancy(access, configured.map(workspacePathNow));
        return (
          same &&
          isDeepStrictEqual(this.configuredDirectories(), configured) &&
          !occupied(item) &&
          (room ? this.sameManualRoom(room) : access.current()) &&
          storage.locked() &&
          isDeepStrictEqual(
            manualInstance(repository, item.path, instance.own.real, item.listed),
            instance,
          )
        );
      } catch {
        return false;
      }
    };
  }

  manualRoomPreview(
    room: ManualRoom,
    directory: string,
    expected: ManualWorktreeContext,
  ): Promise<ManualWorktreePreview> {
    return this.previewFromRoom(room, directory, expected);
  }

  async manualPreview(source: string | ManualRoom, directory: string) {
    return typeof source === "string"
      ? this.reviewManual(await worktreeRepository(source), directory)
      : this.previewFromRoom(source, directory);
  }

  private async previewFromRoom(
    room: ManualRoom,
    directory: string,
    expected?: ManualWorktreeContext,
  ): Promise<ManualWorktreePreview> {
    const { repository, context, origin } = await this.manualContext(room, expected ?? room);
    if (expected && (expected.roomId !== room.roomId || expected.repo !== context.repo))
      throw manualContextChanged();
    try {
      const preview = await this.reviewManual(repository, directory, origin);
      return { context, ...preview };
    } finally {
      await this.manualContext(room, context, origin);
    }
  }

  private async reviewManual(
    repository: Repository,
    directory: string,
    room?: ManualOrigin,
  ): Promise<Omit<ManualWorktreePreview, "context">> {
    const access = room?.panel.access ?? (await this.checkoutAccess(repository));
    const scope = await this.manualScope(repository, directory, access, room);
    const details =
      scope.review.remaining.length || scope.review.unmatched || scope.review.unproven
        ? await this.describeReview(repository.repo, scope.hashes, scope.review)
        : { commits: [] };
    scope.history.check();
    const preview = {
      path: directory,
      ...(scope.item.branch ? { branch: scope.item.branch } : {}),
      headCommit: scope.head,
      merged: scope.merge.merged,
      total: scope.hashes.length,
      ...details,
      confirmation: scope.confirmation,
      ...(scope.branchKept ? { branchKept: true as const } : {}),
      ...(scope.item.otherHive ? { otherHive: true as const } : {}),
      ...(scope.leftovers ? { leftovers: scope.leftovers } : {}),
    };
    if (!room && !access.current()) throw manualContextChanged();
    return preview;
  }

  /** 房主确认后删除手工工作树，另行核实分支结果。不加 --force：有没提交的改动 git 会拒绝 */
  async removeManual(
    source: string | ManualRoom,
    input: { path: string; confirmation: string; roomId: string; by: string },
  ): Promise<RemovalResult & { branch?: string }> {
    this.assertWritable();
    const changed = () =>
      new HiveError(
        "WORKTREE_UNSAFE",
        serverText("error.worktree.manualChanged", { path: input.path }),
      );
    if (typeof source !== "string" && input.roomId !== source.roomId) throw changed();
    const { repository, origin: room } = await (
      typeof source === "string"
        ? worktreeRepository(source).then((repository) => ({ repository, origin: undefined }))
        : this.manualContext(source, source)
    ).catch((error: unknown) => {
      throw error instanceof HiveError &&
        (error.code === "WORKTREE_REPOSITORY_INVALID" || error.code === "WORKTREE_CONTEXT_CHANGED")
        ? changed()
        : error;
    });
    const access = room?.panel.access ?? (await this.checkoutAccess(repository));
    const recheck = (removing = false) =>
      this.manualScope(repository, input.path, access, room, removing).catch((error: unknown) => {
        throw error instanceof WorktreeIdentityError ? changed() : error;
      });
    // 逐行核对可能要几秒，先在写锁外算好记住
    if ((await recheck()).confirmation !== input.confirmation) throw changed();
    return this.serial(repository.repo, "remove manual", async () => {
      const scope = await recheck(true);
      scope.history.check();
      if (scope.confirmation !== input.confirmation) throw changed();
      const { targets, locks, storage, checkoutLock } = scope;
      const record = { repo: repository.repo, path: input.path, target: repository.target };
      // 锁仍在旧仓库里，不能证明按路径重新打开的还是它，引用目录也可能已指向别处。
      const verifyRepository = (commonDir?: string, deleted = false) => {
        try {
          storage.verify(deleted);
          if (
            (deleted || this.sameManualRoom(room, checkoutLock.gitDir)) &&
            (commonDir === undefined ||
              userFs.realpathSync.native(commonDir) === repository.commonDir) &&
            isDeepStrictEqual(manualRepository(repository), scope.instance.repository)
          )
            return;
        } catch {
          // 认不出也要保留分支。
        }
        throw new WorktreeIdentityError(
          serverText("error.worktree.identity", { path: input.path }),
        );
      };
      try {
        storage.checkCheckout();
        if (
          !this.sameManualRoom(room) ||
          !isDeepStrictEqual(
            manualInstance(repository, input.path, checkoutLock.gitDir, scope.item.listed),
            scope.instance,
          )
        )
          throw changed();
      } catch {
        throw changed();
      }
      await withVerifiedTarget(
        record,
        locks,
        async (held) => {
          // 主分支锁住了，合入情况不会再变；目录、提交、文件和占用可能在核对期间变过，最后再看一眼
          const [unchanged, settled] = await Promise.all([
            this.manualUnchanged(repository, scope),
            scope.changes.settled(),
          ]);
          if (!settled || !unchanged() || !held() || !scope.history.sameDepth()) throw changed();
          const { changes, reviewed } = scope;
          await this.removeCheckout(
            { repo: repository.repo, registration: scope.registration },
            input.path,
            changes,
            reviewed,
            async () => {
              const still = await this.manualUnchanged(repository, scope);
              return () => {
                if (!still() || !held() || !scope.history.sameDepth())
                  throw removalInterrupted(input.path);
              };
            },
            undefined,
            scope.history.sameDepth,
          );
          this.manualCache.delete(input.path);
          this.manualInflight.delete(input.path);
        },
        undefined,
        checkoutLock,
        storage,
      ).catch((error: unknown) => {
        throw error instanceof TargetUnavailable ? changed() : error;
      });
      // 工作树 HEAD 和它指向的分支一直锁到目录移除。放开后只用一次新事务，同时核对主分支和待删分支。
      const branch = scope.branchKept ? undefined : scope.item.branch;
      const result: BranchResult = branch
        ? await deleteVerifiedBranch(
            { ...record, branch },
            scope.head,
            access,
            checkoutLock.gitDir,
            scope.history.sameDepth,
            targets,
            verifyRepository,
            storage,
          )
        : { branchDeleted: false };
      // 清配置等收尾工作也要等 Git。返回前只读核实当前分支状态，不再尝试删除同名分支。
      if (branch && result.branchDeleted) {
        let state = await removalBranchState(repository.repo, branch, null, worktreeGit);
        try {
          if (!isDeepStrictEqual(manualRepository(repository), scope.instance.repository))
            state = "unknown";
        } catch {
          state = "unknown";
        }
        if (state !== "absent") {
          result.branchDeleted = false;
          // 收尾只能补充缺失的提示，不能盖掉恢复分支或核对仓库时的具体错误。
          if (!result.branchError && !result.branchErrorText) {
            result.branchErrorText = serverText(
              state === "retained"
                ? "error.worktree.branchRetained"
                : "error.worktree.branchStateUnknown",
              { branch },
            );
            result.branchError =
              state === "retained"
                ? zhText(result.branchErrorText)
                : `${branch} ${zhText(serverText("invocation.outcomeUnknown"))}`;
          }
        }
      }
      this.options.audit?.(
        zhText(
          serverText("worktree.manualRemoved", {
            by: input.by,
            path: input.path,
            branch: branch ?? "-",
            commit: scope.head.slice(0, 12),
          }),
        ),
        {
          roomId: input.roomId,
          ...(room ? { roomCreatedAt: room.context.roomCreatedAt } : {}),
          repo: repository.repo,
          commonDir: repository.commonDir,
          repositoryId: scope.instance.repository.common.id,
          by: input.by,
          branch: branch ?? "",
          headCommit: scope.head,
          merged: String(scope.merge.merged),
          ...(scope.leftovers ? { leftovers: leftoverNames(scope.leftovers) } : {}),
        },
      );
      return { removed: true as const, ...result, ...(branch ? { branch } : {}) };
    });
  }
}
