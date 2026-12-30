import path from "node:path";
import { gitPath } from "./git-branch.js";
import { userFs } from "./user-fs.js";

type Git = typeof import("./worktrees.js").worktreeGit;
type Repository = { repo: string; commonDir: string };

function stamp(file: string) {
  const stat = userFs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}/${stat.ino}/${stat.ctimeNs}/${stat.mtimeNs}/${stat.size}`;
}

async function config(git: Git, cwd: string, file: string, type: "--bool" | "--path", key: string) {
  // Git 确定工作区时不展开 include。未设置和读取失败须分开。
  const result = await git(cwd, [
    "config",
    "--null",
    "--no-includes",
    "--file",
    file,
    type,
    "--get",
    key,
  ]);
  if (result.code === 1 && !result.stdout && !result.stderr) return undefined;
  const [value, end] = result.stdout.split("\0");
  if (result.code || !value || end !== "") throw new Error("Cannot verify worktree config");
  return value;
}

/** 在查询位置前取配置，等主目录和房间的 Git 查询都结束后再同步核对。 */
export async function checkoutConfig({ repo, commonDir }: Repository, root: string, git: Git) {
  let gitDir = commonDir;
  if (root !== repo) {
    const own = await git(root, ["rev-parse", "--absolute-git-dir"]);
    if (own.code) throw new Error("Cannot identify checkout");
    gitDir = userFs.realpathSync.native(own.stdout.replace(/\r?\n$/, ""));
  }
  const linked = gitDir !== commonDir;
  const shared = path.join(commonDir, "config");
  const primary = path.join(commonDir, "config.worktree");
  const local = path.join(gitDir, "config.worktree");
  const files = linked ? [shared, primary, local] : [shared, primary];
  const before = files.map(stamp);
  // Git 根据共享配置决定是否再读 config.worktree，私有文件中的同名开关无法撤销这一步。
  const perWorktree =
    (await config(git, repo, shared, "--bool", "extensions.worktreeConfig")) === "true";
  const sharedPath = await config(git, repo, shared, "--path", "core.worktree");
  const mainPath =
    (perWorktree ? await config(git, repo, primary, "--path", "core.worktree") : undefined) ??
    sharedPath;
  // 关联入口无法区分普通主仓和存放在 meta/.git 的独立元数据。
  // 在 meta 下运行 git status 也会刷新主索引，所以索引不能证明主目录归属。
  if (linked && !mainPath) throw new Error("Cannot identify primary checkout");
  const ownPath =
    linked && perWorktree
      ? ((await config(git, root, local, "--path", "core.worktree")) ?? sharedPath)
      : undefined;
  // 相对路径以该工作区的 Git 目录为基准。保留生效的入口，真实终点相同也可能依赖不同的软链。
  const primaryEntry = mainPath && gitPath(commonDir, mainPath);
  const ownEntry = ownPath && gitPath(gitDir, ownPath);
  const entries = [primaryEntry, ownEntry].filter((entry): entry is string => entry !== undefined);
  // 只看生效的值，但配置文件本身也不能因清理变成断链。stat 跟随软链，单看终点版本无法区分入口。
  const linkedFile = (file: string) =>
    userFs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
  return {
    entries: () => [...entries, ...files.filter(linkedFile)],
    unchanged: () => files.every((file, i) => stamp(file) === before[i]),
    matches: (own: string, main: string) =>
      gitDir === own &&
      (!primaryEntry || userFs.realpathSync.native(primaryEntry) === main) &&
      (!ownEntry || userFs.realpathSync.native(ownEntry) === root),
  };
}
