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

/**
 * 分支刚删掉以后，还有没有别名（符号引用）指着它。这时别名已经悬空，git 的各种列表都不列，只能自己翻引用文件。
 * reftable 没有这些文件，也不用翻：删除前的检查和删除在同一把锁里，中间加不进别名
 */
export async function aliasLeft(commonDir: string, branch: string): Promise<boolean> {
  const { lstat, readdir, readFile, readlink } = userFsPromises;
  const isBranch = (ref: string) => {
    const name = branchName(ref);
    return name !== undefined && foldName(name) === foldName(branch);
  };
  const own = foldName(path.join(commonDir, "refs/heads", branch));
  const pointsAtIt = async (file: string): Promise<boolean> => {
    if ((await lstat(file)).isSymbolicLink()) {
      const link = await readlink(file);
      return isBranch(link) || foldName(path.resolve(path.dirname(file), link)) === own;
    }
    const target = /^ref:\s*(.*?)\s*$/s.exec(await readFile(file, "utf8"))?.[1];
    return target !== undefined && isBranch(target);
  };
  const linked = await readdir(path.join(commonDir, "worktrees")).catch(missing);
  for (const gitDir of [commonDir, ...linked.map((id) => path.join(commonDir, "worktrees", id))]) {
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
