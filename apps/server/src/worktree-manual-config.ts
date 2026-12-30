import path from "node:path";
import { userFs } from "./user-fs.js";

type Git = typeof import("./worktrees.js").worktreeGit;
type Repository = { repo: string; commonDir: string };

function stamp(file: string) {
  const stat = userFs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}/${stat.ino}/${stat.ctimeNs}/${stat.mtimeNs}/${stat.size}`;
}

async function config(git: Git, cwd: string, type: "--bool" | "--path", key: string) {
  // Git 确定工作区时不展开 include。未设置和读取失败须分开。
  const result = await git(cwd, ["config", "--null", "--no-includes", type, "--get", key]);
  if (result.code === 1 && !result.stdout && !result.stderr) return undefined;
  const [value, end] = result.stdout.split("\0");
  if (result.code || !value || end !== "") throw new Error("Cannot verify worktree config");
  return value;
}

export function manualPathMatches(directory: string, value: string | undefined, expected: string) {
  if (!value) return true;
  // Git 先跟随软链再走 ..。path.resolve 和 path.join 都会提前消掉 link/..。
  const raw = path.isAbsolute(value) ? value : directory + path.sep + value;
  return userFs.realpathSync.native(raw) === expected;
}

/**
 * 关联工作树看不出 meta/.git 是普通仓库还是另一工作区单独存放的元数据。
 * 没有显式主目录时，至少一个文件的身份要与主索引里的记录相符。
 * 拒绝副本、硬链接和经过目录软链的路径。无法核实时从主工作区打开。
 */
function matchesIndex(repo: string, output: string) {
  // -z 让文件名与后面的五行 --debug 记录分开。格式不认识就停用。
  const entries = /([^\0]+)\0((?:[^\0\n]*\n){5})/gy;
  const time = (ns: bigint) => `${ns / 1_000_000_000n}:${ns % 1_000_000_000n}`;
  for (const [, name, fields] of output.matchAll(entries)) {
    if (!fields || !name) return false;
    const parts = name.split("/");
    if (
      parts.some((part) => !part || part !== path.basename(part) || part === "." || part === "..")
    )
      return false;
    const filePath = path.join(repo, name);
    const stat = userFs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1n || !stat.ino) continue;
    if (
      parts.length > 1 &&
      userFs.realpathSync.native(path.dirname(filePath)) !== path.dirname(filePath)
    )
      continue;
    // Git 索引中的设备号和文件号各占 32 位，还要核对两个纳秒时间戳和长度。
    const [ctime, mtime, file, , size] = fields.split("\n").map((line) => line.trim());
    if (
      ctime === `ctime: ${time(stat.ctimeNs)}` &&
      mtime === `mtime: ${time(stat.mtimeNs)}` &&
      file === `dev: ${BigInt.asUintN(32, stat.dev)}\tino: ${BigInt.asUintN(32, stat.ino)}` &&
      size?.startsWith(`size: ${stat.size}\tflags: `)
    )
      return true;
  }
  return false;
}

/** 在查询位置前取配置，等主目录和房间的 Git 查询都结束后再同步核对。 */
export async function manualPanelConfig({ repo, commonDir }: Repository, root: string, git: Git) {
  let gitDir = commonDir;
  if (root !== repo) {
    const own = await git(root, ["rev-parse", "--absolute-git-dir"]);
    if (own.code) throw new Error("Cannot identify checkout");
    gitDir = userFs.realpathSync.native(own.stdout.replace(/\r?\n$/, ""));
  }
  const linked = gitDir !== commonDir;
  const files = [path.join(commonDir, "config"), path.join(commonDir, "config.worktree")];
  if (linked) files.push(path.join(gitDir, "config.worktree"));
  const before = files.map(stamp);
  const mainPath = await config(git, repo, "--path", "core.worktree");
  // 未启用分工作树配置时，主仓的 core.worktree 不会改变关联工作树的根目录。
  const ownPath =
    linked && (await config(git, root, "--bool", "extensions.worktreeConfig")) === "true"
      ? await config(git, root, "--path", "core.worktree")
      : undefined;
  let index: string | undefined;
  if (linked && !mainPath) {
    const file = path.join(commonDir, "index");
    files.push(file);
    before.push(stamp(file));
    // 限定要读的索引详情和末次同步检查的文件数，避免大仓库阻塞服务端。
    const paths = await git(repo, ["ls-files", "-z"]);
    const sample = paths.stdout.split("\0", 32).filter(Boolean);
    if (paths.code || !before.at(-1) || !sample.length)
      throw new Error("Cannot confirm primary checkout");
    const result = await git(repo, [
      "--literal-pathspecs",
      "ls-files",
      "--debug",
      "-z",
      "--",
      ...sample,
    ]);
    if (result.code) throw new Error("Cannot read primary checkout index");
    index = result.stdout;
  }
  return (own: string, main: string) =>
    gitDir === own &&
    manualPathMatches(commonDir, mainPath, main) &&
    manualPathMatches(gitDir, ownPath, root) &&
    (index === undefined || (main === repo && matchesIndex(repo, index))) &&
    files.every((file, i) => stamp(file) === before[i]);
}
