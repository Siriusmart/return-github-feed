import path from "node:path";
import { branchName, foldName } from "./git-names.js";
import { userFsPromises } from "./user-fs.js";

type Git = typeof import("./worktrees.js").worktreeGit;

/** for-each-ref 会跳过损坏的引用，不能用列表里缺少某个分支来证明它已删除。 */
export async function removalBranchState(
  repo: string,
  branch: string,
  expectedHead: string,
  git: Git,
): Promise<"absent" | "retained" | "unknown"> {
  const ref = `refs/heads/${branch}`;
  try {
    if ((await git(repo, ["check-ref-format", ref])).code !== 0) return "unknown";
    const exists = await git(repo, ["show-ref", "--exists", ref]);
    let absent = exists.code === 2;
    if (!absent) {
      // 旧 Git 不识别 --exists（129）。先排除符号引用，包括指向已删除分支的引用。
      if (exists.code !== 0 && exists.code !== 129) return "unknown";
      const symbolic = await git(repo, ["symbolic-ref", "--quiet", "--no-recurse", ref]);
      if (symbolic.code !== 1 || symbolic.stderr) return "unknown";
      if (exists.code === 129) {
        const check = await git(repo, ["show-ref", "--verify", "--quiet", ref]);
        if (check.stderr || (check.code !== 0 && check.code !== 1)) return "unknown";
        absent = check.code === 1;
      }
    }
    if (!absent) {
      const head = await git(repo, ["show-ref", "--verify", "--hash", ref]);
      return head.code === 0 && !head.stderr && head.stdout.trim() === expectedHead
        ? "retained"
        : "unknown";
    }

    // 文件后端遇到悬空的文件系统软链也可能报告不存在。老 Git 原样输出未知的格式选项。
    const location = await git(repo, [
      "rev-parse",
      "--show-ref-format",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (location.code !== 0 || location.stderr) return "unknown";
    const [format, commonDir, extra] = location.stdout.trimEnd().split(/\r?\n/);
    if (format === "reftable") return "absent";
    if (
      (format !== "files" && format !== "--show-ref-format") ||
      !commonDir ||
      extra !== undefined ||
      !path.isAbsolute(commonDir)
    )
      return "unknown";
    try {
      await userFsPromises.lstat(path.join(commonDir, ref));
      return "unknown";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
    }
  } catch {
    return "unknown";
  }
}

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  return [];
};

const pointsAt = (branch: string) => (ref: string) => {
  const name = branchName(ref);
  return name !== undefined && foldName(name) === foldName(branch);
};

/** 仓库里另外那些工作目录各自的 Git 目录 */
const linkedGitDirs = async (commonDir: string) =>
  (await userFsPromises.readdir(path.join(commonDir, "worktrees")).catch(missing)).map((id) =>
    path.join(commonDir, "worktrees", id),
  );

/** 这个 Git 目录的引用现在是哪一版，改过任何一个都会变。只有 reftable 格式的有 */
const tablesOf = (gitDir: string) =>
  userFsPromises
    .readFile(path.join(gitDir, "reftable/tables.list"), "utf8")
    .catch((error: NodeJS.ErrnoException) => missing(error)[0]);

/** 这些 Git 目录的引用文件里，有没有别名（符号引用）指着这条分支。悬空的也找得到，git 的各种列表都不列悬空的 */
async function aliasIn(gitDirs: string[], commonDir: string, branch: string): Promise<boolean> {
  const { lstat, readdir, readFile, readlink } = userFsPromises;
  const isBranch = pointsAt(branch);
  const own = foldName(path.join(commonDir, "refs/heads", branch));
  const pointsAtIt = async (file: string): Promise<boolean> => {
    if ((await lstat(file)).isSymbolicLink()) {
      const link = await readlink(file);
      return isBranch(link) || foldName(path.resolve(path.dirname(file), link)) === own;
    }
    const target = /^ref:\s*(.*?)\s*$/s.exec(await readFile(file, "utf8"))?.[1];
    return target !== undefined && isBranch(target);
  };
  for (const gitDir of gitDirs) {
    // HEAD、ORIG_HEAD 这类放在最外层，其余的都在 refs 里
    const top = (await readdir(gitDir, { withFileTypes: true }).catch(missing)).filter(
      (entry) => !entry.isDirectory() && /^[A-Z_-]+$/.test(entry.name),
    );
    const files = top.map((entry) => path.join(gitDir, entry.name));
    const pending = [path.join(gitDir, "refs")];
    for (let directory = pending.pop(); directory; directory = pending.pop())
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(missing))
        (entry.isDirectory() ? pending : files).push(path.join(directory, entry.name));
    for (const file of files)
      if (await pointsAtIt(file).catch((error: NodeJS.ErrnoException) => missing(error).length > 0))
        return true;
  }
  return false;
}

/**
 * 删分支之前：别的工作目录里，有没有只属于它的别名（refs/worktree/、refs/bisect/ 这些）指着这条分支。
 * 从主工作区列引用看不到它们。普通格式直接翻文件；reftable 得挨个换到那边的 Git 目录去列
 */
export async function aliasElsewhere(
  repo: string,
  commonDir: string,
  branch: string,
  git: Git,
): Promise<boolean> {
  const linked = await linkedGitDirs(commonDir);
  if (await aliasIn(linked, commonDir, branch)) return true;
  for (const gitDir of linked) {
    if ((await tablesOf(gitDir)) === undefined) continue;
    const list = (...options: string[]) =>
      git(repo, [`--git-dir=${gitDir}`, "for-each-ref", "--format=%(symref)", ...options]);
    let listed = await list("--include-root-refs");
    // 旧版 Git 不认得这个参数
    if (listed.code === 129) listed = await list();
    if (listed.code !== 0) throw new Error(listed.stderr.trim() || "git for-each-ref");
    if (listed.stdout.split(/\r?\n/).some(pointsAt(branch))) return true;
  }
  return false;
}

/**
 * reftable 仓库里，别的工作目录各自的引用现在是哪一版。它们不归删分支时的那把锁管，刚加上的别名在分支删掉
 * 以后又列不出来，所以前后比一比。普通格式的由 aliasLeft 去翻
 */
export async function linkedTables(commonDir: string): Promise<string> {
  const versions: string[] = [];
  for (const gitDir of await linkedGitDirs(commonDir)) {
    const tables = await tablesOf(gitDir);
    if (tables !== undefined) versions.push(gitDir, tables);
  }
  return versions.join("\n");
}

/** 分支刚删掉以后，还有没有别名指着它。reftable 没有这些文件，另有办法（见 linkedTables） */
export async function aliasLeft(commonDir: string, branch: string): Promise<boolean> {
  return aliasIn([commonDir, ...(await linkedGitDirs(commonDir))], commonDir, branch);
}
