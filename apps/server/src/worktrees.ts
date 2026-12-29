import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { userFsPromises } from "./user-fs.js";
import path from "node:path";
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
import { gitOperationName, slowOps } from "./slow-ops.js";
import { unmatchedOnTarget } from "./worktree-content.js";
import { scanLeftovers } from "./worktree-leftovers.js";
import { removalBranchState } from "./worktree-refs.js";
import {
  dependencyPlan,
  planCommand,
  prepareDependencies,
  type DependencyOutcome,
} from "./worktree-deps.js";

const { lstat, mkdir, readFile, realpath } = userFsPromises;

type GitResult = { code: number; stdout: string; stderr: string };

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
/** 没锁住目标分支：正被别的 Git 占用，或已经移动。还没有删除任何东西。 */
class TargetUnavailable extends HiveError {}
const cleanupIssue = Symbol("cleanupIssue");
const legacyGitDir = Symbol("legacyGitDir");
type InspectedStatus = WorktreeStatus & {
  [cleanupIssue]?: "replaced" | "retry" | "uncertain";
  [legacyGitDir]?: string;
};

/** 没沿用「上次用的任务目录」的原因，交给 Bridge 写进这次开工的提示和任务卡片 */
export type FocusDropped = {
  focusDropped: { worktreeId: string; path: string; branch: string; reason: string };
};
type Checkout = {
  path: string;
  branch: string | undefined;
  head: string | undefined;
  locked: boolean;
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
  const branchOf = (headName: string | undefined) =>
    headName?.startsWith("refs/heads/") ? headName.slice("refs/heads/".length) : undefined;
  if (await present("rebase-merge"))
    return { kind: "rebase", branch: branchOf(await read("rebase-merge/head-name")) };
  if (await present("rebase-apply")) {
    if (await present("rebase-apply/applying")) return { kind: "am" };
    return { kind: "rebase", branch: branchOf(await read("rebase-apply/head-name")) };
  }
  if (await present("BISECT_START")) return { kind: "bisect", branch: await read("BISECT_START") };
  return undefined;
}

/** 解析 `git log --format=%x01%H --name-only`：每个提交改了哪些文件 */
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

/** 改动文件集合的指纹：文件名去掉空白（和 patch-id 的算法一致）、排序后取哈希；没改文件为 "" */
function fileSetKey(names: string[]): string {
  if (names.length === 0) return "";
  const hash = createHash("sha1");
  for (const name of names.map((item) => item.replace(/\s/g, "")).sort()) hash.update(`${name}\0`);
  return hash.digest("hex");
}

/** 列一次任务线时整个仓库只读一遍的东西：仓库元数据、所有 checkout、所有分支的提交 */
type RepositorySnapshot = {
  repository: Repository;
  checkouts: Checkout[];
  tips: Map<string, string>;
};
type Repository = { repo: string; commonDir: string; target: string };

/** 判断合入时比对的主分支：远端跟踪分支在前，本机分支在后。内容在哪一个上都不会丢 */
type MergeTarget = { ref: string; name: string; commit: string };
type MergeCheck = { merged: boolean; mergeMethod?: WorktreeStatus["mergeMethod"] };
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
type RepositoryRef = Pick<ManagedWorktree, "repo" | "commonDir" | "path">;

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

type RemovalResult = { removed: true; branchDeleted: boolean; branchError?: string };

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
 * 排到时第一条 git 就直接报超时（spawnGitPipe 不再起新进程），不会白跑一遍
 */
function beforeLookupDeadline<Result>(work: Promise<Result>, ms: number): Promise<Result> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(lookupTimeout(ms)), ms);
    timer.unref?.();
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

export function worktreeGit(cwd: string, args: string[], input?: string): Promise<GitResult> {
  return recordedGit(cwd, undefined, args, input);
}

async function recordedGit(
  cwd: string,
  producer: string[] | undefined,
  args: string[],
  input?: string,
): Promise<GitResult> {
  const started = performance.now();
  let failed = false;
  try {
    return await spawnGitPipe(cwd, producer, args, input);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    slowOps.record({
      kind: "git",
      name: producer
        ? `${gitOperationName(producer)} | ${gitOperationName(args)}`
        : gitOperationName(args),
      durationMs: performance.now() - started,
      repo: cwd,
      ...(failed ? { failed } : {}),
    });
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return { ...env, GIT_TERMINAL_PROMPT: "0" };
}

/** 后台取远端分支时不弹任何登录框：要密码、要确认主机指纹的一律当作连不上 */
const NO_PROMPT_ENV = {
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS_REQUIRE: "force",
  SSH_ASKPASS: "false",
};

function gitProcess(cwd: string, args: string[]) {
  return spawn(
    "git",
    [
      "-c",
      `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
      "-c",
      "core.fsmonitor=false",
      "-C",
      cwd,
      ...args,
    ],
    {
      env: args[0] === "fetch" ? { ...gitEnv(), ...NO_PROMPT_ENV } : gitEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
}

/** 输出上限：防止一条命令把几百 MB 读进内存；管道里前一条的输出直接流给后一条，不算在内 */
const GIT_OUTPUT_LIMIT = 16 * 1024 * 1024;

/**
 * 起一条 git；给了 producer 就先起它，把它的输出直接接到这条的输入上（相当于 `git A | git B`），
 * 大段 diff 不经过 Node、也不受输出上限限制。producer 失败按 git 失败返回它的退出码和报错。
 */
function spawnGitPipe(
  cwd: string,
  producer: string[] | undefined,
  args: string[],
  input?: string,
): Promise<GitResult> {
  const deadline = lookupDeadline.getStore();
  const limitMs =
    deadline === undefined
      ? GIT_TIMEOUT_MS
      : Math.min(GIT_TIMEOUT_MS, deadline.at - performance.now());
  // 这次查询已经到点：不再起新的 git
  if (deadline && limitMs <= 0) return Promise.reject(lookupTimeout(deadline.ms));
  return new Promise((resolve, reject) => {
    const source = producer ? gitProcess(cwd, producer) : undefined;
    const child = gitProcess(cwd, args);
    let stdout = "";
    let stderr = "";
    let sourceStderr = "";
    let bytes = 0;
    let stopped = false;
    let sourceCode: number | undefined = source ? undefined : 0;
    let code: number | undefined;
    const stop = (timedOut: boolean) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      source?.kill("SIGKILL");
      child.kill("SIGKILL");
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
    const settle = () => {
      if (stopped || code === undefined || sourceCode === undefined) return;
      clearTimeout(timer);
      if (sourceCode !== 0) resolve({ code: sourceCode, stdout: "", stderr: sourceStderr });
      else resolve({ code, stdout, stderr });
    };
    const collect = (chunk: string, target: "stdout" | "stderr" | "source") => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > GIT_OUTPUT_LIMIT) return stop(false);
      if (target === "stdout") stdout += chunk;
      else if (target === "stderr") stderr += chunk;
      else sourceStderr += chunk;
    };
    const failed = (error: Error) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      source?.kill("SIGKILL");
      child.kill("SIGKILL");
      reject(error);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => collect(chunk, "stdout"));
    child.stderr.on("data", (chunk: string) => collect(chunk, "stderr"));
    child.stdin.on("error", () => undefined);
    child.on("error", failed);
    child.on("close", (exit) => {
      code = exit ?? -1;
      settle();
    });
    if (source) {
      source.stderr.setEncoding("utf8");
      source.stderr.on("data", (chunk: string) => collect(chunk, "source"));
      source.stdin.on("error", () => undefined);
      // 后一条提前退出时前一条会写到断掉的管道，这不算错，以后一条的结果为准
      source.stdout.on("error", () => undefined);
      source.on("error", failed);
      source.on("close", (exit) => {
        sourceCode = exit ?? -1;
        settle();
      });
      source.stdout.pipe(child.stdin);
      source.stdin.end(input);
    } else child.stdin.end(input);
  });
}

async function git(cwd: string, args: string[], input?: string): Promise<string> {
  return gitOutput(await worktreeGit(cwd, args, input));
}

/** `git producer | git args`：失败照 git() 的规矩报错 */
async function gitPipe(
  cwd: string,
  producer: string[],
  args: string[],
  input?: string,
): Promise<string> {
  return gitOutput(await recordedGit(cwd, producer, args, input));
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

async function checkouts(repo: string): Promise<Checkout[]> {
  const output = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  return output
    .split("\0\0")
    .filter(Boolean)
    .map((block) => {
      const fields = block.split("\0");
      return {
        path: path.normalize(fields.find((field) => field.startsWith("worktree "))!.slice(9)),
        branch: fields.find((field) => field.startsWith("branch refs/heads/"))?.slice(18),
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

async function readRefs(repo: string, patterns: string[]): Promise<Map<string, string>> {
  const refs = await git(repo, [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)",
    ...patterns,
  ]);
  return new Map(
    refs
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\0") as [string, string]),
  );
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

/** 主分支和核对时一样，一条都没动过 */
async function sameTargets(repo: string, target: string, known: MergeTarget[]): Promise<boolean> {
  const current = await mergeTargets(repo, target).catch(() => undefined);
  return isDeepStrictEqual(current, known);
}

/**
 * 只验证目标引用，不写入提交。prepare 成功后 Git 会锁住这些引用，直到 abort 或管道关闭。
 * 仅在删除前的短窗口持锁。若目标已经移动、被占用或 Git 不支持事务，本次放弃清理。
 */
async function withVerifiedTarget<T>(
  record: Pick<ManagedWorktree, "repo" | "path" | "target">,
  targets: MergeTarget[],
  run: (held: () => boolean) => Promise<T>,
): Promise<T> {
  const unsafe = () =>
    new TargetUnavailable(
      "WORKTREE_UNSAFE",
      serverText("error.worktree.targetBusy", { path: record.path, branch: record.target }),
    );
  if (
    !targets.length ||
    targets.some(({ ref, commit }) => ref.includes("\0") || !/^[0-9a-f]+$/.test(commit))
  )
    throw unsafe();
  const child = gitProcess(record.repo, [
    "-c",
    "core.filesRefLockTimeout=0",
    "update-ref",
    "--stdin",
    "-z",
  ]);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const held = () =>
    child.exitCode === null && child.signalCode === null && !child.killed && child.stdin.writable;
  child.stderr.resume();
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(unsafe());
      timer = setTimeout(fail, GIT_TIMEOUT_MS);
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.once("close", fail);
      let reply = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        reply += chunk;
        if (reply.length > 1024) fail();
        else if (/^start: ok\r?\nprepare: ok\r?\n$/.test(reply)) resolve();
      });
      child.stdin.write(
        `start\0${targets.map(({ ref, commit }) => `verify ${ref}\0${commit}\0`).join("")}prepare\0`,
      );
    });
    clearTimeout(timer);
    if (!held()) throw unsafe();
    return await run(held);
  } finally {
    clearTimeout(timer);
    child.stdin.end("abort\0");
    const timeout = setTimeout(() => child.kill(), GIT_TIMEOUT_MS);
    await closed;
    clearTimeout(timeout);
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
    const [bare, gitCommonDir] = (
      await git(cwd, [
        "rev-parse",
        "--is-bare-repository",
        "--path-format=absolute",
        "--git-common-dir",
      ])
    ).split("\n");
    if (bare?.trim() !== "false") throw new Error("Bare repository");
    const commonDir = await realpath(gitCommonDir!.trim());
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
 * 或者房主确认过要丢弃。
 */
async function deleteVerifiedBranch(
  record: Pick<ManagedWorktree, "repo" | "branch">,
  tip: string,
): Promise<{ branchDeleted: boolean; branchError?: string }> {
  const retained = (text?: string) => ({
    branchDeleted: false,
    branchError:
      text ?? zhText(serverText("error.worktree.branchRetained", { branch: record.branch })),
  });
  try {
    // git worktree add --force 能让两个目录用同一条分支，删了会弄坏另一个
    if ((await checkouts(record.repo)).some((item) => item.branch === record.branch))
      return retained();
    const deletion = await worktreeGit(record.repo, [
      "update-ref",
      "--no-deref",
      "-d",
      `refs/heads/${record.branch}`,
      tip,
    ]);
    if (deletion.code !== 0) return retained();
    // 和 git branch -d 一样，把这条分支的上游配置也清掉；没配置过会报错，不用管
    await worktreeGit(record.repo, [
      "config",
      "--local",
      "--remove-section",
      `branch.${record.branch}`,
    ]).catch(() => undefined);
    return { branchDeleted: true };
  } catch (error) {
    return retained(error instanceof Error ? error.message : String(error));
  }
}

/** fingerprint：目标分支名和两边分支的提交；有人提交或合入就对不上，立刻重新检查 */
type CachedStatus = { status: InspectedStatus; at: number; fingerprint: string };

/** 点「刷新」时最多等远端几毫秒；没等到就先按本机记着的远端分支列，取到后下一次轮询自然更新 */
const REMOTE_WAIT_MS = 3_000;

/** 同时检查几条任务线：一条要跑十几个 git 进程，全部并发会把机器拖慢，逐条串行又太久 */
const STATUS_CONCURRENCY = 4;
/** 合入判断按（分支提交, 目标提交）缓存：两边都没动结论就不会变，上限防止无限增长 */
const MERGE_CACHE_LIMIT = 1_000;
/**
 * 按提交号缓存的 patch-id 最多几条：提交的内容不会变，一个仓库目标分支上最近 500 个提交、加上
 * 各分支整体的改动，几个仓库也用不满；每条不到 200 字节
 */
const PATCH_ID_CACHE_LIMIT = 20_000;
/**
 * 一条 `git log -p | git patch-id` 算几个提交：大仓库里一个合并提交的改动就可能有几 MB，分小批算、
 * 算完一批就记下来，机器再忙一条命令也不会跑到 20 秒超时；超时了下次也只用重算那一批
 */
const PATCH_ID_BATCH = 25;
/** 一条命令列几个提交改了哪些文件：只比目录树，可以多一些 */
const FILE_SET_BATCH = 100;
/** 算 patch-id 用的 diff 参数：二进制改动也要算进去，不走外部 diff 和文本转换 */
const PATCH_DIFF_OPTIONS = ["--binary", "--no-ext-diff", "--no-textconv", "--no-color"];

/** 列出的挡住清理的忽略文件最多几条：够人看清是什么，不把整个目录树塞进状态 */
const IGNORED_FILES_LIMIT = 20;
/** 逐提交比对时最多看目标分支上多少个提交。改了哪些文件按提交号缓存，几千个也只有第一次慢一点 */
const TARGET_HISTORY_LIMIT = 5_000;
/** 丢弃前给房主看的提交最多列几条 */
const DISCARD_PREVIEW_LIMIT = 20;

/**
 * 能重新生成、清理时不用保护的忽略文件：任意层级的依赖目录（真实目录或软链，pnpm workspace
 * 各包下的也算）和构建产物。.env、本地配置等其余被忽略的文件照旧挡住清理。
 */
const DISPOSABLE_DIRECTORIES = new Set(["node_modules", "dist", "coverage", ".astro"]);

function disposableIgnored(entry: string): boolean {
  const parts = entry.replace(/\/$/, "").split("/");
  return parts.some((part) => DISPOSABLE_DIRECTORIES.has(part)) || entry.endsWith(".tsbuildinfo");
}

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
 * 截图目录里挡住清理的条目（相对仓库根，目录带 `/`）；空数组表示整个目录都能删。
 * 只在 git 已经判定 `output/` 整个被忽略时调用，所以里面不会有被跟踪的文件。
 */
export async function screenshotBlockers(
  checkout: string,
  inspected?: Set<string>,
): Promise<string[]> {
  const blockers: string[] = [];
  let scanned = 0;
  const walk = async (relative: string): Promise<boolean> => {
    for (const entry of await userFsPromises.readdir(path.join(checkout, relative), {
      withFileTypes: true,
    })) {
      if (++scanned > SCREENSHOT_SCAN_LIMIT) return false;
      const child = `${relative}${entry.name}`;
      if (entry.isDirectory()) {
        if (!(await walk(`${child}/`))) return false;
      } else if (!entry.isFile() || !screenshotArtifact(entry.name)) blockers.push(child);
      else inspected?.add(child);
    }
    return true;
  };
  try {
    const info = await lstat(path.join(checkout, SCREENSHOT_DIRECTORY));
    if (!info.isDirectory() || !(await walk(SCREENSHOT_DIRECTORY))) return [SCREENSHOT_DIRECTORY];
  } catch {
    return [SCREENSHOT_DIRECTORY];
  }
  return blockers;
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

/** 旧工作区路径可能保留了输入的大小写。按文件系统解析，末尾目录已不存在时核对其现存祖先。 */
async function workspacePath(workspace: string): Promise<string | undefined> {
  let current = workspace;
  for (;;) {
    try {
      return path.resolve(await realpath(current), path.relative(current, workspace));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if (parent === current || (code !== "ENOENT" && code !== "ENOTDIR")) return undefined;
      current = parent;
    }
  }
}

function containsWorkspace(directory: string, workspace: string): boolean {
  const relative = path.relative(directory, workspace);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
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
  private readonly mergeCache = new Map<
    string,
    { merged: boolean; mergeMethod?: WorktreeStatus["mergeMethod"] }
  >();
  /** 种类（patch / files）+ commonDir + 提交号（或「起点..终点」）→ patch-id 或改动文件指纹，见 perCommit */
  private readonly patchIds = new Map<string, string>();
  /** 正在算的：同时检查的几条任务线不重复算同一个提交 */
  private readonly patchIdsInflight = new Map<string, Promise<string>>();
  /** 每个仓库最近一次取远端主分支：什么时候、成没成 */
  private readonly remotes = new Map<
    string,
    { checkedAt?: string; failed?: true; running?: Promise<void> }
  >();
  private readonly manualCache = new Map<
    string,
    { status: ManualWorktree; at: number; fingerprint: string }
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
      /** 本机 Agent 的工作目录：不是 Hive 建的工作树里有它们就不给删 */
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
    const paths = new Set(
      this.options.database.listRoomWorkspaces(true).map((room) => room.workspace),
    );
    return new Map(
      await Promise.all([...paths].map(async (p) => [p, await workspacePath(p)] as const)),
    );
  }

  private canAutoRemove(
    record: ManagedWorktree,
    headCommit: string,
    paths: ReadonlyMap<string, string | undefined>,
  ): boolean {
    if (
      !record.checkoutMarked ||
      headCommit === record.baseCommit ||
      !this.autoCleanup(record.roomId)
    )
      return false;
    if (record.phase !== "ready" && !interruptedRemoval(record, headCommit)) return false;
    // 最后一次异步检查期间新设的工作区还没解析，保留到下次扫描。
    return !this.options.database.listRoomWorkspaces(true).some(({ workspace }) => {
      const resolved = paths.get(workspace);
      return (
        !resolved ||
        containsWorkspace(record.path, workspace) ||
        containsWorkspace(record.path, resolved)
      );
    });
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

  private pruneCleanupBatches(statuses: WorktreeStatus[] = [], roomId?: string): void {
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
      const items = batch.items.filter(
        (item) =>
          records.has(item.id) &&
          (!current.get(item.id)?.headCommit ||
            current.get(item.id)?.headCommit === item.headCommit),
      );
      if (items.length === batch.items.length) continue;
      batch.items = items;
      if (!items.length) batch.state = "expired";
      this.saveBatch(batch);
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
  private forgetNotice(item: WorktreeCleanupBatch["items"][number]): void {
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
    const [tips, listed] = await Promise.all([
      readRefs(repository.repo, ["refs/heads/", targetRefs(repository.target)[0]!.ref]),
      checkouts(repository.repo),
    ]);
    return { repository, checkouts: listed, tips };
  }

  private async scanInner(): Promise<void> {
    const statuses: InspectedStatus[] = [];
    const recordsByRepo = new Map<string, ManagedWorktree[]>();
    for (const record of this.allRecords()) {
      let bucket = recordsByRepo.get(record.repo);
      if (!bucket) recordsByRepo.set(record.repo, (bucket = []));
      bucket.push(record);
    }
    for (const [repoPath, repoRecords] of recordsByRepo) {
      if (this.closed) return;
      let snapshot: RepositorySnapshot | undefined;
      try {
        const repository = await worktreeRepository(repoPath);
        snapshot = await this.buildSnapshot(repository);
      } catch {
        // 仓库不可用时退回逐条 status() 产出原始错误
      }
      for (const record of repoRecords) {
        if (this.closed) return;
        // 后台定时扫描，不在写锁里，也不急：每次重新核对磁盘状态，但复用同一仓库的 refs / checkouts 快照
        const status = await this.status(
          record,
          snapshot?.repository.target ?? record.target,
          snapshot,
        );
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
    this.pruneCleanupBatches(statuses);
    // Git 扫描可能跨过一次开关切换或删房。等所有候选都查完，再按当前登记和设置一起分组。
    // 旧版没有登记工作树标记。只接受房主在面板中对当前实例的确认，不能经扫描生成新的批次。
    const candidates = statuses.filter(
      (status) => status.worktree.checkoutMarked && status.removable && status.headCommit,
    );
    const paths = candidates.length ? await this.workspacePaths() : new Map<string, string>();
    const groups = new Map<string, WorktreeCleanupBatch>();
    const interrupted: ManagedWorktree[] = [];
    for (const status of candidates) {
      const record = status.worktree;
      if (!status.headCommit || !this.stillRegistered(record) || this.writes.has(record.id))
        continue;
      if (record.phase !== "ready") {
        if (this.canAutoRemove(record, status.headCommit, paths)) interrupted.push(record);
        continue;
      }
      const notice = this.options.database
        .connection()
        .prepare("SELECT head_commit FROM managed_worktree_notices WHERE worktree_id = ?")
        .get(record.id) as { head_commit: string } | undefined;
      if (notice?.head_commit === status.headCommit) continue;
      const key = `${record.roomId}\0${record.ownerName}`;
      const automatic = this.autoCleanup(record.roomId);
      if (automatic && !this.canAutoRemove(record, status.headCommit, paths)) continue;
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
    const resumeErrors = new Map<string, string | undefined>();
    for (const record of interrupted) {
      if (this.closed) return;
      resumeErrors.set(record.id, await this.resumeRemoval(record));
    }
    const statusById = new Map(statuses.map((status) => [status.worktree.id, status]));
    // 本轮因占用、开关或 Git 锁未能续清的项目仍由续清逻辑接管，原批次不能再次删除。值是没清掉的原因，空的表示只是被占用。
    const recovering = new Map<string, { batchId: string; reason: string }>();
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
        const busy =
          this.writes.has(record.id) ||
          this.dependencyJobs.has(record.id) ||
          this.options.activeInvocations(record).length > 0;
        recovering.set(record.id, {
          batchId: batch.id,
          reason: busy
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
        if (listed.some((entry) => entry.path === record.path || entry.branch === record.branch))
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
      const link = await readFile(path.join(own, "gitdir"), "utf8");
      if (path.resolve(own, link.replace(/\r?\n$/, "")) !== path.join(record.path, ".git"))
        throw unverified();
      const marker = path.join(own, "superhive-id");
      if (install) {
        // 只有本次 git worktree add 新建的目录才写标记，复用、扫描、清理都不能补写。
        await userFsPromises.writeFile(marker, record.id, { flag: "wx", mode: 0o600 });
      } else if (!record.checkoutMarked) {
        // 旧登记无法证明升级前的身份。只将房主本次看到的实例绑定到手动请求，
        // 摘要只能核对这一次手动选择，不能代替后台清理所需的原始标记。
        if (!(await pathMissing(marker))) throw unverified();
        const hash = createHash("sha256").update(
          JSON.stringify([record.id, record.roomId, record.branch, record.path]),
        );
        for (const name of [path.join(record.path, ".git"), path.join(own, "gitdir")]) {
          const stat = await lstat(name, { bigint: true });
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
    if (record.pendingRemoval) {
      const link = await lstat(path.join(record.path, ".git")).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        },
      );
      if (!link && (await pathMissing(record.path)))
        throw new WorktreeIdentityError(serverText("error.worktree.missingDirectory", params));
      if (!link?.isFile())
        throw new ReplacedCheckout(serverText("error.worktree.replaced", params));
    } else if (!checkout) {
      throw new WorktreeIdentityError(serverText("error.worktree.notCheckout", params));
    }
    // 一条 rev-parse 同时问两件事，按参数顺序各输出一行：仓库共用的 .git，和这个目录自己的 gitdir
    const [commonDir, gitDir] = await git(record.path, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--git-dir",
    ])
      .then(async (output) => {
        const [common = "", own = ""] = output.split("\n");
        return [await realpath(common.trim()), own.trim()] as const;
      })
      .catch((error: unknown) => {
        // 机器忙（git 超时）照旧抛出，可以稍后重试；目录里根本不是 Git 仓库就是被换掉了
        if (error instanceof HiveError && error.code === "WORKTREE_GIT_LIMIT") throw error;
        throw new WorktreeIdentityError(serverText("error.worktree.replaced", params));
      });
    if (commonDir !== record.commonDir)
      throw new ReplacedCheckout(serverText("error.worktree.otherRepository", params));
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

  /** 依次和远端、本机的主分支比，哪个能证明已合入就用哪个 */
  private async merged(
    record: RepositoryRef,
    tip: string,
    targets: MergeTarget[],
  ): Promise<MergeResult> {
    for (const target of targets) {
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
    const cached = this.mergeCache.get(key);
    if (cached) return cached;
    const result = await slowOps.track("worktrees.merged", { repo: record.path }, () =>
      this.mergedBetween(record, tip, target),
    );
    if (this.mergeCache.size >= MERGE_CACHE_LIMIT)
      this.mergeCache.delete(this.mergeCache.keys().next().value!);
    this.mergeCache.set(key, result);
    return result;
  }

  /** 缓存里的 patch-id；有就挪到最后，淘汰时先丢最久没用过的 */
  private cachedPatchId(key: string): string | undefined {
    const value = this.patchIds.get(key);
    if (value === undefined) return undefined;
    this.patchIds.delete(key);
    this.patchIds.set(key, value);
    return value;
  }

  private rememberPatchId(key: string, value: string): void {
    this.patchIds.delete(key);
    if (this.patchIds.size >= PATCH_ID_CACHE_LIMIT)
      this.patchIds.delete(this.patchIds.keys().next().value!);
    this.patchIds.set(key, value);
  }

  /** 两个提交之间整体改动的 patch-id（空 diff 为 ""）；diff 直接流给 patch-id，不读进内存 */
  private async rangePatchId(record: RepositoryRef, from: string, to: string): Promise<string> {
    const key = `patch\0${record.commonDir}\0${from}..${to}`;
    const known = this.cachedPatchId(key);
    if (known !== undefined) return known;
    const output = await gitPipe(
      record.repo,
      ["diff", ...PATCH_DIFF_OPTIONS, from, to, "--"],
      ["patch-id", "--stable"],
    );
    const patch = output.trim().split(" ")[0] ?? "";
    this.rememberPatchId(key, patch);
    return patch;
  }

  /**
   * 一批提交各自相对第一个父提交的某项结果（patch-id 或改动文件集合）。提交的内容不会变，结果按
   * 「仓库 + 提交号」长期缓存，目标分支前进以后只算新增的提交；几条任务线同时检查时目标分支上的
   * 提交大多相同，别的检查正在算的就等它的结果。没缓存的分批一批接一批地算，每批只起一条命令。
   */
  private async perCommit(
    kind: "patch" | "files",
    record: RepositoryRef,
    revisions: string[],
    batchSize: number,
    compute: (batch: string[]) => Promise<Map<string, string>>,
  ): Promise<Map<string, string>> {
    const keyOf = (revision: string) => `${kind}\0${record.commonDir}\0${revision}`;
    const result = new Map<string, string>();
    const waiting: Array<[string, Promise<string>]> = [];
    const missing: string[] = [];
    for (const revision of revisions) {
      const known = this.cachedPatchId(keyOf(revision));
      if (known !== undefined) result.set(revision, known);
      else {
        const pending = this.patchIdsInflight.get(keyOf(revision));
        if (pending) waiting.push([revision, pending]);
        else missing.push(revision);
      }
    }
    let previous: Promise<unknown> = Promise.resolve();
    for (let start = 0; start < missing.length; start += batchSize) {
      const batch = missing.slice(start, start + batchSize);
      const job = previous.then(async () => {
        const computed = await compute(batch);
        for (const revision of batch)
          this.rememberPatchId(keyOf(revision), computed.get(revision) ?? "");
        return computed;
      });
      previous = job;
      for (const revision of batch) {
        const key = keyOf(revision);
        const pending = job.then((computed) => computed.get(revision) ?? "");
        this.patchIdsInflight.set(key, pending);
        void pending
          .finally(() => {
            if (this.patchIdsInflight.get(key) === pending) this.patchIdsInflight.delete(key);
          })
          .catch(() => undefined);
        waiting.push([revision, pending]);
      }
    }
    for (const [revision, pending] of waiting) result.set(revision, await pending);
    return result;
  }

  /**
   * 一批提交各自相对第一个父提交改了哪些文件，压成一个指纹（没改文件为 ""）。只比较目录树、不读
   * 文件内容，很便宜。指纹相同是 patch-id 相同的必要条件：patch-id 把 diff 头里的文件名（去掉空白）
   * 也算进去，所以这里同样去掉空白再比
   */
  private async fileSetBatch(record: RepositoryRef, batch: string[]): Promise<Map<string, string>> {
    const output = await git(
      record.repo,
      [
        "log",
        "--no-walk=unsorted",
        "--stdin",
        "--format=%x01%H",
        "--no-show-signature",
        "--name-only",
        "--diff-merges=first-parent",
        "--no-ext-diff",
      ],
      `${batch.join("\n")}\n`,
    );
    const names = filesByCommit(output);
    return new Map(batch.map((revision) => [revision, fileSetKey(names.get(revision) ?? [])]));
  }

  /** 两个提交之间改了哪些文件的指纹，见 fileSetBatch */
  private async rangeFileSet(record: RepositoryRef, from: string, to: string): Promise<string> {
    const key = `files\0${record.commonDir}\0${from}..${to}`;
    const known = this.cachedPatchId(key);
    if (known !== undefined) return known;
    const output = await git(record.repo, ["diff", "--name-only", "--no-ext-diff", from, to, "--"]);
    const value = fileSetKey(output.split("\n").filter(Boolean));
    this.rememberPatchId(key, value);
    return value;
  }

  private async patchIdBatch(record: RepositoryRef, batch: string[]): Promise<Map<string, string>> {
    const output = await gitPipe(
      record.repo,
      [
        "log",
        "--no-walk=unsorted",
        "--stdin",
        "--format=commit %H",
        "--no-show-signature",
        "-p",
        "--diff-merges=first-parent",
        ...PATCH_DIFF_OPTIONS,
      ],
      ["patch-id", "--stable"],
      `${batch.join("\n")}\n`,
    );
    const computed = new Map<string, string>();
    for (const line of output.split("\n")) {
      const [patch, revision] = line.trim().split(" ");
      if (patch && revision) computed.set(revision, patch);
    }
    // 改动为空（比如只改了提交信息的空提交）的提交 patch-id 不输出，perCommit 记成 ""
    return computed;
  }

  /**
   * 合并提交自己带的改动（按提交列出文件）：重新自动合一遍，和提交里的不一样的地方就是。解过冲突、合并时顺手改过的都算；
   * 一样的不列，它的内容全在别的提交里。旧版 Git 不认这个参数时返回 undefined。
   */
  private async mergeEdits(
    record: RepositoryRef,
    range: string[],
  ): Promise<Map<string, string[]> | undefined> {
    const { code, stdout } = await worktreeGit(record.repo, [
      "-c",
      "core.quotePath=false",
      "log",
      "--merges",
      "--remerge-diff",
      "--no-renames",
      "--format=%x01%H",
      "--name-only",
      "--no-show-signature",
      "--no-ext-diff",
      ...range,
      "--",
    ]);
    if (code !== 0) return undefined;
    const edits = [...filesByCommit(stdout)].filter(([, files]) => files.length > 0);
    return new Map(edits);
  }

  /**
   * 这些提交里，改动在目标分支上找不到一模一样的有哪些；没改文件的空提交不算。用已按提交缓存的改动文件集合加按需
   * patch-id，代替每次重算全历史的 `git cherry`：多条未合入分支共享同一份目标提交缓存。
   * quick：只要判断是不是全都有，文件集合就对不上时直接返回，不再算 patch-id
   */
  private async unmatchedCommits(
    record: RepositoryRef,
    commits: string[],
    targetCommits: string[],
    quick: boolean,
  ): Promise<string[]> {
    const fileSets = (revisions: string[]) =>
      this.perCommit("files", record, revisions, FILE_SET_BATCH, (batch) =>
        this.fileSetBatch(record, batch),
      );
    const patches = (revisions: string[]) =>
      this.perCommit("patch", record, revisions, PATCH_ID_BATCH, (batch) =>
        this.patchIdBatch(record, batch),
      );
    const own = await fileSets(commits);
    const changed = commits.filter((revision) => own.get(revision));
    if (!changed.length || !targetCommits.length) return changed;
    const byFileSet = new Map<string, string[]>();
    for (const [revision, key] of await fileSets(targetCommits)) {
      if (!key) continue;
      const list = byFileSet.get(key);
      if (list) list.push(revision);
      else byFileSet.set(key, [revision]);
    }
    const comparable = changed.filter((revision) => byFileSet.has(own.get(revision)!));
    if (quick && comparable.length < changed.length) return changed;
    const candidates = [
      ...new Set(comparable.flatMap((revision) => byFileSet.get(own.get(revision)!)!)),
    ];
    const [ownPatches, targetPatches] = await Promise.all([
      patches(comparable),
      patches(candidates),
    ]);
    const known = new Set([...targetPatches.values()].filter(Boolean));
    return changed.filter((revision) => {
      const patch = ownPatches.get(revision);
      return !patch || !known.has(patch);
    });
  }

  private async plainCommits(record: RepositoryRef, range: string): Promise<string[]> {
    return (
      await git(record.repo, [
        "rev-list",
        "--no-merges",
        `--max-count=${TARGET_HISTORY_LIMIT}`,
        range,
      ])
    )
      .split("\n")
      .filter(Boolean);
  }

  private async mergedBetween(
    record: RepositoryRef,
    tip: string,
    target: string,
  ): Promise<MergeCheck> {
    // 分支提交是目标的祖先，当且仅当两者的合并基就是分支提交本身：一条命令同时拿到合并基
    const fork = (await git(record.repo, ["merge-base", tip, target])).trim();
    if (fork === tip) return { merged: true, mergeMethod: "ancestor" };

    // 一次读取分支提交及其父提交：同时判断分支上是否含合并提交，并拿到需要比对的提交列表
    const branchLines = (await git(record.repo, ["rev-list", "--parents", `${fork}..${tip}`]))
      .trim()
      .split("\n")
      .filter(Boolean);
    const hasBranchMerges = branchLines.some((line) => line.split(" ").length > 2);
    // 合并提交的内容来自两边，单独看有没有自己的改动（见 plainMerges），这里只比普通提交
    const branchCommits = branchLines
      .map((line) => line.split(" "))
      .filter((revisions) => revisions.length <= 2)
      .map((revisions) => revisions[0]!);

    // 一次读取目标分支第一父链及其父提交，供 patches 与 squash 共同复用
    const firstParentLines = (
      await git(record.repo, [
        "rev-list",
        "--parents",
        "--first-parent",
        `--max-count=${TARGET_HISTORY_LIMIT}`,
        `${fork}..${target}`,
      ])
    )
      .trim()
      .split("\n")
      .filter(Boolean);
    const history = firstParentLines.map((line) => line.split(" ")[0]!);
    const targetHasMerges = firstParentLines.some((line) => line.split(" ").length > 2);

    // 1. patches（cherry-pick / rebase 逐提交合入，包括推送前改过提交时间的）
    if (branchCommits.length > 0 && history.length > 0) {
      const branchFileSets = await this.perCommit(
        "files",
        record,
        branchCommits,
        FILE_SET_BATCH,
        (batch) => this.fileSetBatch(record, batch),
      );
      if (branchCommits.some((revision) => branchFileSets.get(revision))) {
        // 目标分支沿第一父链不含合并提交时，非合并提交列表与 history 完全相同，省一次 rev-list
        const targetCommits = targetHasMerges
          ? await this.plainCommits(record, `${fork}..${target}`)
          : history;
        if (
          targetCommits.length > 0 &&
          !(await this.unmatchedCommits(record, branchCommits, targetCommits, true)).length &&
          (!hasBranchMerges || (await this.mergeEdits(record, [`${fork}..${tip}`]))?.size === 0)
        )
          return { merged: true, mergeMethod: "patches" };
      }
    }

    // 2. squash 合入：分支整体的改动和目标分支上某个提交（沿第一父）的改动一样。
    // 先比改了哪些文件（便宜），文件对得上的才算 patch-id：大仓库里合并提交的 diff 动辄几 MB
    if (history.length === 0) return { merged: false };
    const files = await this.rangeFileSet(record, fork, tip);
    if (!files) return { merged: false };
    const fileSets = await this.perCommit("files", record, history, FILE_SET_BATCH, (batch) =>
      this.fileSetBatch(record, batch),
    );
    const candidates = history.filter((revision) => fileSets.get(revision) === files);
    if (candidates.length === 0) return { merged: false };
    const patch = await this.rangePatchId(record, fork, tip);
    if (!patch) return { merged: false };
    const patches = await this.perCommit("patch", record, candidates, PATCH_ID_BATCH, (batch) =>
      this.patchIdBatch(record, batch),
    );
    return candidates.some((revision) => patches.get(revision) === patch)
      ? { merged: true, mergeMethod: "squash" }
      : { merged: false };
  }

  async status(
    record: ManagedWorktree,
    expectedTarget = record.target,
    snapshot?: RepositorySnapshot,
  ): Promise<InspectedStatus> {
    const status = await slowOps.track("worktrees.status", { repo: record.path }, () =>
      this.inspect(record, expectedTarget, snapshot),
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
      const { operation, gitDir } = await this.identity(record, snapshot?.checkouts);
      const legacyCheckout = record.checkoutMarked
        ? undefined
        : await this.checkoutMarker(record, gitDir);
      const tip = snapshot?.tips.get(`refs/heads/${record.branch}`);
      const known = snapshot && targetsFrom(snapshot.tips, record.target);
      const targets = known?.some((item) => item.name === record.target)
        ? known
        : await mergeTargets(record.repo, record.target);
      const headCommit = tip ?? (await commit(record.repo, `refs/heads/${record.branch}`));
      const { dirty, untracked, ignoredFiles } = await this.changes(
        record.path,
        !!record.checkoutMarked && !!interruptedRemoval(record, headCommit),
      ).catch((error: unknown) => {
        throw new CleanupDeferred(error instanceof Error ? error.message : String(error));
      });
      const ignored = ignoredFiles.length > 0;
      const { status: merged } = await this.merged(record, headCommit, targets);
      return {
        worktree: record,
        dirty,
        ...(legacyCheckout ? { legacyCheckout, [legacyGitDir]: gitDir } : {}),
        untracked,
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
        untracked: changes?.untracked ?? false,
        ignored: false,
        merged: false,
        activeInvocationIds,
        removable: false,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof ReplacedCheckout
          ? { [cleanupIssue]: "replaced" as const }
          : error instanceof CheckoutUnavailable || error instanceof CleanupDeferred
            ? { [cleanupIssue]: "retry" as const }
            : switched
              ? {}
              : { [cleanupIssue]: "uncertain" as const }),
        ...(switched ? { branchSwitched: switched } : {}),
      };
    }
  }

  /** 同时读取提交、分支、普通文件和忽略文件。删除前若须遍历截图目录，遍历结束再核对一次。 */
  private async changes(directory: string, leftoverDeletions = false, beforeRemoval = false) {
    const status = () =>
      git(directory, [
        "status",
        "--porcelain=v2",
        "-z",
        "--branch",
        "--no-ahead-behind",
        // matching 只列出直接匹配规则的目录，不逐个列出 node_modules 里的文件。
        "--untracked-files=all",
        "--ignored=matching",
      ]);
    const snapshot = await status();
    const entries = snapshot.split("\0").filter(Boolean);
    const blocking = blockingIgnored(
      entries.filter((entry) => entry.startsWith("! ")).map((entry) => entry.slice(2)),
    );
    // 根目录的截图目录单独看里面是什么：全是图片就不挡，混了别的文件就只列那些文件
    const ignoredFiles = blocking.filter((entry) => entry !== SCREENSHOT_DIRECTORY);
    let changedDuringScan = false;
    if (blocking.includes(SCREENSHOT_DIRECTORY)) {
      const inspected = beforeRemoval ? new Set<string>() : undefined;
      ignoredFiles.push(...(await screenshotBlockers(directory, inspected)));
      if (inspected && !ignoredFiles.length) {
        // --ignored=matching 只报整个 output/，还要检查走过的子目录里有没有后来写入的文件。
        const files = await git(directory, [
          "ls-files",
          "--others",
          "-z",
          "--",
          SCREENSHOT_DIRECTORY,
        ]);
        changedDuringScan =
          files.split("\0").some((file) => file && !inspected.has(file)) ||
          (await status()) !== snapshot;
      }
    }

    // 只有清理记录匹配，才允许缺少已跟踪文件。暂存删除（D.）仍然挡住清理。
    const missing = (entry: string) => entry.startsWith("1 .D N... ");
    return {
      dirty:
        changedDuringScan ||
        entries.some((entry) => !/^[#!?] /.test(entry) && !(leftoverDeletions && missing(entry))),
      untracked: entries.some((entry) => entry.startsWith("? ")),
      // porcelain v2 的普通条目在路径前有八个字段。保留路径中的空格、换行和前导短横线。
      missingTracked: entries.filter(missing).map((entry) => entry.split(" ").slice(8).join(" ")),
      ignoredFiles,
      matches: (branch: string, tip: string) =>
        entries.includes(`# branch.head ${branch}`) && entries.includes(`# branch.oid ${tip}`),
    };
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
    const statuses: Array<WorktreeStatus | undefined> = Array.from({ length: records.length });
    let next = 0;
    const worker = async () => {
      while (next < records.length) {
        const index = next++;
        const record = records[index]!;
        const fingerprint = [
          repository.target,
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
    const clean = status.missing
      ? true
      : !status.error &&
        !status.operation &&
        !status.dirty &&
        !status.untracked &&
        !status.ignored &&
        status.merged;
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
      const gitDir = cached.status[legacyGitDir];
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
            (item) => item.branch === record.branch && item.path !== record.path,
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
          const taken = this.records(record.repo).some(
            (item) => item.id !== record.id && item.branch === branch,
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
        const status = await this.status(record, repository.target);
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
        const pending = record.checkoutMarked ? interruptedRemoval(record, tip) : undefined;
        if (
          input.resume
            ? !pending || pending.deleteBranch !== input.deleteBranch
            : input.batchId && record.phase !== "ready"
        )
          throw unsafe();
        const { operation, gitDir } = await this.identity(record);
        if (operation) throw operationInProgress(record.path, operation);
        const targets = await mergeTargets(record.repo, record.target);
        const { status: merge, evidence } = await this.merged(record, tip, targets);
        if (!merge.merged || !evidence) throw unsafe();
        const paths = input.automatic ? await this.workspacePaths() : undefined;
        // 在申请目标锁前先确认文件状态，避免让耗时的合入计算、工作区解析阻塞主仓写入。
        // 申请期间也可能出现 .env 等 Git 默认可删的文件，拿到锁后连同当前登记再查一遍。
        const recheck = async (final = false) => {
          const changes = await this.changes(record.path, !!pending, final).catch(
            (error: unknown) => {
              if (automaticBatch)
                throw new CleanupDeferred(error instanceof Error ? error.message : String(error));
              throw error;
            },
          );
          if ((await this.checkoutMarker(record, gitDir)) !== input.legacyCheckout)
            throw reviewLegacy(record);
          const kept =
            withLeftovers && changes.ignoredFiles.length
              ? await this.leftoversOf(record.path, changes.ignoredFiles)
              : undefined;
          if (withLeftovers && kept?.confirmation !== input.leftovers) throw leftoversChanged();
          const occupied =
            this.dependencyJobs.has(record.id) ||
            this.options.activeInvocations(record).length !== 0;
          if (occupied && automaticBatch) throw new CleanupDeferred();
          if (
            changes.dirty ||
            changes.untracked ||
            !changes.matches(record.branch, tip) ||
            (changes.ignoredFiles.length && !kept) ||
            !this.stillRegistered(record) ||
            (input.batchId && !this.cleanupBatch(input.batchId)) ||
            occupied ||
            (paths && !this.canAutoRemove(record, tip, paths))
          )
            throw unsafe();
          return { ...changes, leftovers: kept };
        };
        await recheck();
        await refuseSubmodules(record, gitDir);
        let leftovers: WorktreeLeftovers | undefined;
        let result = await withVerifiedTarget(record, [evidence], async (held) => {
          const changes = await recheck(true);
          leftovers = changes.leftovers;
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
            if ((await recheck(true)).missingTracked.length || !held()) throw unsafe();
          }
          // 所有复查通过才记为清理中，避免下轮把复查未通过的目录当成中断的清理继续删。
          delete record.discardFailed;
          record.pendingRemoval =
            input.resume && pending
              ? pending
              : {
                  roomId: record.roomId,
                  branch: record.branch,
                  headCommit: tip,
                  deleteBranch: input.deleteBranch !== false,
                  batchId: input.batchId ?? null,
                  ...(input.legacyCheckout ? { legacyCheckout: input.legacyCheckout } : {}),
                };
          record.phase = "removing";
          this.save(record);
          try {
            await git(record.repo, ["worktree", "remove", "--", record.path]);
          } catch (error) {
            if (this.stillRegistered(record)) {
              record.phase = "error";
              this.save(record);
            }
            throw error;
          }
          if (input.deleteBranch === false) return { removed: true as const, branchDeleted: false };
          return {
            removed: true as const,
            ...(held() && this.stillRegistered(record)
              ? await deleteVerifiedBranch(record, tip)
              : {
                  branchDeleted: false,
                  branchError: zhText(serverText("error.worktree.identity", { path: record.path })),
                }),
          };
        });
        // reftable 持锁时不能删任何分支。放开后确认主分支没动过，再删一次。
        if (
          input.deleteBranch !== false &&
          !result.branchDeleted &&
          this.stillRegistered(record) &&
          (await commit(record.repo, evidence.ref).catch(() => undefined)) === evidence.commit
        )
          result = { removed: true, ...(await deleteVerifiedBranch(record, tip)) };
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

  /** 「丢弃并删除」前给房主看：这条分支上有、目标分支上没有的提交 */
  async discardPreview(workspace: string, path: string): Promise<WorktreeDiscardPreview> {
    const repository = await worktreeRepository(workspace);
    const record = this.records(repository.repo).find((item) => item.path === path);
    if (!record)
      throw new HiveError(
        "WORKTREE_UNREGISTERED",
        serverText("error.worktree.unregistered", { path }),
      );
    const headCommit = await commit(record.repo, `refs/heads/${record.branch}`);
    const targets = await mergeTargets(record.repo, record.target);
    const { hashes, confirmation } = await this.discardScope(record, headCommit, targets);
    const { ignoredFiles } = await this.changes(record.path);
    const [review, leftovers] = await Promise.all([
      this.discardReview(record, targets, headCommit, hashes),
      ignoredFiles.length ? this.leftoversOf(record.path, ignoredFiles) : undefined,
    ]);
    return {
      headCommit,
      total: hashes.length,
      ...review,
      confirmation,
      ...(leftovers ? { leftovers } : {}),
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

  /**
   * 会丢的提交里真正要看的是哪些：主分支上有一模一样改动的先排除（改过提交时间、主分支改写过历史时会有一大批），
   * 剩下的列出来，再逐行核对它们碰过的文件。只给房主参考，查不出来不影响丢弃。
   */
  private async discardReview(
    record: RepositoryRef,
    targets: MergeTarget[],
    tip: string,
    hashes: string[],
  ): Promise<Pick<WorktreeDiscardPreview, "commits" | "equivalent" | "unmatched">> {
    let remaining = hashes;
    let unmatched: WorktreeUnmatched | undefined;
    try {
      const range = [tip, "--not", ...targets.map((target) => target.commit)];
      const edits = hashes.length ? await this.mergeEdits(record, range) : undefined;
      const merges = new Set(
        (await git(record.repo, ["rev-list", "--merges", ...range, "--"])).split("\n"),
      );
      const plain = hashes.filter((hash) => !merges.has(hash));
      for (const target of targets) {
        const fork = (await git(record.repo, ["merge-base", tip, target.commit])).trim();
        const missing = await this.unmatchedCommits(
          record,
          plain,
          await this.plainCommits(record, `${fork}..${target.commit}`),
          false,
        );
        const kept = new Set([...missing, ...(edits ? edits.keys() : merges)]);
        const rest = hashes.filter((hash) => kept.has(hash));
        if (rest.length < remaining.length) remaining = rest;
        // 旧版 Git 认不出合并提交自己改了什么，就把整条分支改过的文件都核对一遍
        const files = edits
          ? [...new Set([...edits.values(), ...(await this.filesOf(record, missing))].flat())]
          : undefined;
        const result = await unmatchedOnTarget(record.repo, target, tip, worktreeGit, files);
        if (result && (!unmatched || result.total < unmatched.total)) unmatched = result;
        if (unmatched?.total === 0) break;
      }
    } catch {
      // git 太慢或对象缺失：照旧列出全部提交，由房主自己判断
      remaining = hashes;
      unmatched = undefined;
    }
    return {
      commits: await this.listCommits(record.repo, remaining),
      ...(remaining.length < hashes.length ? { equivalent: hashes.length - remaining.length } : {}),
      ...(unmatched ? { unmatched } : {}),
    };
  }

  private async filesOf(record: RepositoryRef, commits: string[]): Promise<string[][]> {
    if (!commits.length) return [];
    // -z 的格式不好分提交；这里只要文件名，关掉转义就行，带换行的名字后面会跳过核对
    const output = await git(
      record.repo,
      [
        "-c",
        "core.quotePath=false",
        "log",
        "--no-walk=unsorted",
        "--stdin",
        "--format=%x01%H",
        "--no-show-signature",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
      ],
      `${commits.join("\n")}\n`,
    );
    return [...filesByCommit(output).values()];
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
    const headCommit = await commit(record.repo, `refs/heads/${record.branch}`);
    const { ignoredFiles } = await this.changes(record.path);
    return { headCommit, leftovers: await this.leftoversOf(record.path, ignoredFiles) };
  }

  /** 有别的 Git 仓库、或文件多到没法逐个核对时直接报错：不能靠一句确认就删 */
  private async leftoversOf(directory: string, entries: string[]): Promise<WorktreeLeftovers> {
    const scan = await scanLeftovers(directory, entries);
    if (scan.ok) return scan.leftovers;
    throw new HiveError(
      "WORKTREE_UNSAFE",
      serverText(
        scan.reason === "repository"
          ? "error.worktree.leftoverRepository"
          : "error.worktree.leftoverTooMany",
        { path: path.join(directory, scan.path) },
      ),
    );
  }

  /**
   * 丢弃会丢掉哪些提交，以及对应的确认凭据。只绑定实际范围，不绑定目标分支的提交号：
   * 主分支照常前进、范围没变时，房主看过的确认仍然有效。
   */
  private async discardScope(
    record: ManagedWorktree,
    tip: string,
    targets: MergeTarget[],
  ): Promise<{ hashes: string[]; confirmation: string }> {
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
    const confirmation = createHash("sha256")
      .update(
        JSON.stringify([record.id, record.branch, record.discardRevision ?? null, tip, hashes]),
      )
      .digest("hex");
    return { hashes, confirmation };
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
  ): Promise<{
    removed: true;
    branchDeleted: boolean;
    branchError?: string;
    discarded: string[];
  }> {
    this.assertWritable();
    const repository = await worktreeRepository(workspace);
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
        const status = await this.status(record, repository.target);
        if (status.operation) throw operationInProgress(record.path, status.operation);
        if (!status.discardable || status.headCommit !== input.expectedCommit) throw unsafe();
        if (
          !record.checkoutMarked &&
          (!input.expected ||
            !input.legacyCheckout ||
            input.legacyCheckout !== status.legacyCheckout)
        )
          throw reviewLegacy(record);
        const tip = input.expectedCommit;
        const targets = await mergeTargets(record.repo, record.target);
        const { hashes: discarded, confirmation } = await this.discardScope(record, tip, targets);
        if (input.confirmation !== confirmation) throw changed();
        const { operation, gitDir } = await this.identity(record);
        if (operation) throw operationInProgress(record.path, operation);
        const changes = await this.changes(record.path, false, true);
        const leftovers = changes.ignoredFiles.length
          ? await this.leftoversOf(record.path, changes.ignoredFiles)
          : undefined;
        if (leftovers?.confirmation !== input.leftovers) throw leftoversChanged();
        if ((await this.checkoutMarker(record, gitDir)) !== input.legacyCheckout)
          throw reviewLegacy(record);
        if (
          changes.dirty ||
          changes.untracked ||
          !changes.matches(record.branch, tip) ||
          !this.stillRegistered(record) ||
          this.dependencyJobs.has(record.id) ||
          this.options.activeInvocations(record).length !== 0
        )
          throw unsafe();
        await refuseSubmodules(record, gitDir);
        const deleteBranch = async () =>
          this.stillRegistered(record)
            ? deleteVerifiedBranch(record, tip)
            : {
                branchDeleted: false,
                branchError: zhText(serverText("error.worktree.identity", { path: record.path })),
              };
        // 核对范围之后主分支还可能回退，那样会多丢没预览过的提交。锁住它再删，锁不住就什么都不删。
        let { branchDeleted, branchError } = await withVerifiedTarget(
          record,
          targets,
          async (held): Promise<{ branchDeleted: boolean; branchError?: string }> => {
            if (!held()) throw changed();
            delete record.pendingRemoval;
            delete record.discardFailed;
            record.discardRevision = randomUUID();
            record.phase = "removing";
            this.save(record);
            try {
              // 不加 --force：目录里这时冒出改动，git 会拒绝，宁可不删
              await git(record.repo, ["worktree", "remove", "--", record.path]);
            } catch (error) {
              if (this.stillRegistered(record)) {
                record.phase = "error";
                record.discardFailed = true;
                this.save(record);
              }
              throw error;
            }
            return held() ? deleteBranch() : { branchDeleted: false };
          },
        ).catch((error: unknown) => {
          throw error instanceof TargetUnavailable ? changed() : error;
        });
        // reftable 持锁时不能删任何分支。放开后确认主分支没动过，再删一次。
        if (!branchDeleted && (await sameTargets(record.repo, record.target, targets)))
          ({ branchDeleted, branchError } = await deleteBranch());
        branchError ??= branchDeleted
          ? undefined
          : zhText(serverText("error.worktree.branchRetained", { branch: record.branch }));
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
          branchDeleted,
          ...(branchError ? { branchError } : {}),
          discarded,
        };
      });
    });
  }

  /**
   * 远端主分支（origin/main）的情况。refresh 时先取一次最新的，只动这一条远端跟踪分支；连不上就用本机上次取到的。
   * 没有远端主分支的仓库返回 undefined，只看本机主分支。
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
      current.running ??= worktreeGit(repository.repo, [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-auto-gc",
        "--no-write-fetch-head",
        "origin",
        `+refs/heads/${repository.target}:${ref}`,
      ])
        .then(
          ({ code }) => code === 0,
          () => false,
        )
        .then((ok) => {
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

  /** 仓库里不是 Hive 建的工作树。只读，不登记、不接管；目录已经不在的不列 */
  async manual(workspace: string, options: { fresh?: boolean } = {}): Promise<ManualWorktree[]> {
    const repository = await worktreeRepository(workspace);
    const [items, targets, occupied] = await Promise.all([
      this.manualCheckouts(repository),
      mergeTargets(repository.repo, repository.target),
      this.occupiedDirectories(),
    ]);
    const statuses: ManualWorktree[] = [];
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const index = next++;
        const item = items[index]!;
        const fingerprint = JSON.stringify([item, targets]);
        const ttl = this.options.statusCacheMs ?? 60_000;
        let cached = options.fresh ? undefined : this.manualCache.get(item.path);
        if (!cached || cached.fingerprint !== fingerprint || Date.now() - cached.at >= ttl) {
          const status = await this.inspectManual(repository, item, targets);
          this.manualCache.set(item.path, (cached = { status, at: Date.now(), fingerprint }));
        }
        const inUse = occupied.some((directory) => containsWorkspace(item.path, directory));
        statuses[index] = inUse
          ? { ...cached.status, blocked: "workspace", removable: false }
          : cached.status;
      }
    };
    await Promise.all(Array.from({ length: Math.min(STATUS_CONCURRENCY, items.length) }, worker));
    const present = new Set(items.map((item) => item.path));
    for (const key of this.manualCache.keys())
      if (!present.has(key) && containsWorkspace(path.dirname(repository.repo), key))
        this.manualCache.delete(key);
    return statuses;
  }

  private async manualCheckouts(repository: Repository): Promise<Checkout[]> {
    // 第一个永远是主工作区。登记的都是真实路径，手工建的可能带着软链，两种写法都比
    const [, ...linked] = await checkouts(repository.repo);
    const registered = new Set(this.records(repository.repo).map((record) => record.path));
    const present = await Promise.all(
      linked.map(async (item) => ({
        item,
        real: await realpath(item.path).catch(() => undefined),
      })),
    );
    return present.flatMap(({ item, real }) =>
      real && !registered.has(real) && !registered.has(item.path) ? [item] : [],
    );
  }

  /** 各房间（含归档的）和本机 Agent 的工作目录，原样和解析过软链的都算 */
  private async occupiedDirectories(): Promise<string[]> {
    const rooms = await this.workspacePaths();
    const agents = this.options.agentDirectories?.() ?? [];
    const resolved = await Promise.all(agents.map((directory) => workspacePath(directory)));
    return [...rooms.keys(), ...rooms.values(), ...agents, ...resolved].filter(
      (directory): directory is string => Boolean(directory),
    );
  }

  /** 确实是这个仓库的一个 linked worktree。instance 认的是这一次建的目录，同路径重建过就不一样 */
  private async manualIdentity(
    repository: Repository,
    directory: string,
  ): Promise<{ gitDir: string; instance: string; operation: GitOperation | undefined }> {
    const mismatch = () =>
      new WorktreeIdentityError(serverText("error.worktree.identity", { path: directory }));
    const link = await lstat(path.join(directory, ".git"), { bigint: true }).catch(() => undefined);
    if (!link?.isFile()) throw mismatch();
    const [common = "", own = "", top = ""] = (
      await git(directory, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--git-dir",
        "--show-toplevel",
      ])
    ).split("\n");
    const gitDir = await realpath(own.trim());
    if (
      (await realpath(common.trim())) !== repository.commonDir ||
      path.dirname(gitDir) !== path.join(repository.commonDir, "worktrees") ||
      (await realpath(top.trim())) !== (await realpath(directory))
    )
      throw mismatch();
    return {
      gitDir,
      instance: `${link.dev}/${link.ino}/${link.birthtimeNs}`,
      operation: (await gitOperation(gitDir))?.kind,
    };
  }

  private async inspectManual(
    repository: Repository,
    item: Checkout,
    targets: MergeTarget[],
  ): Promise<ManualWorktree> {
    const base = {
      path: item.path,
      ...(item.branch ? { branch: item.branch } : {}),
      ...(item.head ? { headCommit: item.head } : {}),
      ...(item.locked ? { blocked: "locked" as const } : {}),
    };
    try {
      if (!item.head) throw new Error("No commit is checked out");
      const { gitDir, operation } = await this.manualIdentity(repository, item.path);
      const { dirty, untracked, ignoredFiles } = await this.changes(item.path);
      const { status: merged } = await this.merged(
        { ...repository, path: item.path },
        item.head,
        targets,
      );
      // 每次提交、切换分支都会追加这个文件；index 会被 git status 顺手改，不能用
      const activeAt = await lstat(path.join(gitDir, "logs", "HEAD")).then(
        (info) => info.mtime.toISOString(),
        () => undefined,
      );
      return {
        ...base,
        dirty,
        untracked,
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
      };
    }
  }

  /** 删除前后各算一遍：目录、分支、提交、会丢什么、残留文件，都绑进同一个凭据 */
  private async manualScope(repository: Repository, directory: string) {
    const item = (await this.manualCheckouts(repository)).find((entry) => entry.path === directory);
    if (!item?.head)
      throw new HiveError(
        "WORKTREE_UNREGISTERED",
        serverText("error.worktree.manualGone", { path: directory }),
      );
    const head = item.head;
    const { gitDir, instance, operation } = await this.manualIdentity(repository, directory);
    if (operation) throw operationInProgress(directory, operation);
    const occupied = await this.occupiedDirectories();
    const { dirty, untracked, ignoredFiles } = await this.changes(directory);
    if (
      item.locked ||
      dirty ||
      untracked ||
      occupied.some((entry) => containsWorkspace(directory, entry))
    )
      throw new HiveError(
        "WORKTREE_UNSAFE",
        serverText("error.worktree.manualUnsafe", { path: directory }),
      );
    await refuseSubmodules({ path: directory }, gitDir);
    const targets = await mergeTargets(repository.repo, repository.target);
    const { status: merge } = await this.merged({ ...repository, path: directory }, head, targets);
    // 主分支也可能检出在别的目录里：目录可以删，分支不能动
    const branchKept = item.branch
      ? [repository.target, "main", "master"].includes(item.branch)
      : false;
    const deletesBranch = Boolean(item.branch) && !branchKept;
    // 分支会一起删：主分支上没有的提交就丢了。不删分支时，只有哪条分支都够不着的提交才会丢
    const hashes = (
      await git(repository.repo, [
        "rev-list",
        head,
        "--not",
        ...(deletesBranch ? targets.map((target) => target.commit) : ["--branches", "--remotes"]),
        "--",
      ])
    )
      .split("\n")
      .filter(Boolean);
    const leftovers = ignoredFiles.length
      ? await this.leftoversOf(directory, ignoredFiles)
      : undefined;
    const confirmation = createHash("sha256")
      .update(
        JSON.stringify([
          directory,
          instance,
          item.branch ?? null,
          head,
          merge.merged,
          hashes,
          leftovers?.confirmation ?? null,
        ]),
      )
      .digest("hex");
    return { item, head, targets, merge, branchKept, hashes, leftovers, confirmation };
  }

  async manualPreview(workspace: string, directory: string): Promise<ManualWorktreePreview> {
    const repository = await worktreeRepository(workspace);
    const scope = await this.manualScope(repository, directory);
    // 已合入的、或者提交在别的分支上还有的，没什么会丢，不用列
    const review =
      scope.merge.merged || !scope.hashes.length
        ? { commits: [] }
        : await this.discardReview(
            { ...repository, path: directory },
            scope.targets,
            scope.head,
            scope.hashes,
          );
    return {
      path: directory,
      ...(scope.item.branch ? { branch: scope.item.branch } : {}),
      headCommit: scope.head,
      merged: scope.merge.merged,
      total: scope.hashes.length,
      ...review,
      confirmation: scope.confirmation,
      ...(scope.branchKept ? { branchKept: true as const } : {}),
      ...(scope.leftovers ? { leftovers: scope.leftovers } : {}),
    };
  }

  /** 房主看过清单、确认后删掉一个不是 Hive 建的工作树，分支一起删。不加 --force：有没提交的改动 git 会拒绝 */
  async removeManual(
    workspace: string,
    input: { path: string; confirmation: string; roomId: string; by: string },
  ): Promise<RemovalResult & { branch?: string }> {
    this.assertWritable();
    const repository = await worktreeRepository(workspace);
    return this.serial(repository.repo, "remove manual", async () => {
      const verify = async () => {
        const scope = await this.manualScope(repository, input.path);
        if (scope.confirmation !== input.confirmation)
          throw new HiveError(
            "WORKTREE_UNSAFE",
            serverText("error.worktree.manualChanged", { path: input.path }),
          );
        return scope;
      };
      const { targets } = await verify();
      const record = { repo: repository.repo, path: input.path, target: repository.target };
      const removed = await withVerifiedTarget(record, targets, async (held) => {
        // 等锁期间也可能有新提交、新文件，锁住后再完整核对一遍
        const scope = await verify();
        if (!held())
          throw new HiveError(
            "WORKTREE_UNSAFE",
            serverText("error.worktree.manualChanged", { path: input.path }),
          );
        await git(repository.repo, ["worktree", "remove", "--", input.path]);
        this.manualCache.delete(input.path);
        const branch = scope.branchKept ? undefined : scope.item.branch;
        return {
          scope,
          branch,
          result:
            branch && held()
              ? await deleteVerifiedBranch({ repo: repository.repo, branch }, scope.head)
              : { branchDeleted: false },
        };
      });
      const { scope, branch } = removed;
      let result: { branchDeleted: boolean; branchError?: string } = removed.result;
      // reftable 持锁时不能删任何分支。放开后确认主分支没动过，再删一次
      if (
        branch &&
        !result.branchDeleted &&
        (await sameTargets(repository.repo, repository.target, targets))
      )
        result = await deleteVerifiedBranch({ repo: repository.repo, branch }, scope.head);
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
