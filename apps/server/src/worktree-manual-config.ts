import { isUtf8 } from "node:buffer";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gitPath } from "./git-branch.js";
import { userFs } from "./user-fs.js";

type Git = typeof import("./worktrees.js").worktreeGit;
type Repository = { repo: string; commonDir: string };

function version(stat?: BigIntStats) {
  return stat && `${stat.dev}/${stat.ino}/${stat.ctimeNs}/${stat.mtimeNs}/${stat.size}`;
}

function stamp(file: string) {
  return version(userFs.statSync(file, { bigint: true, throwIfNoEntry: false }));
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

/** 归档后末几层可能已经不存在。 */
function workspaceFolder(workspace: string) {
  let current = workspace;
  for (;;) {
    try {
      if (userFs.statSync(current, { throwIfNoEntry: false })?.isDirectory()) return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

class UnknownPointer extends Error {}

/** Git 接受带大量行尾的 gitfile。超出读取上限或路径不能原样表示时不能当成没有入口。 */
export function readGitPointer(file: string, size: number | bigint) {
  if (size > 1024 * 1024) throw new UnknownPointer("Git pointer too large");
  const bytes = userFs.readFileSync(file);
  if (bytes.length !== Number(size) || !isUtf8(bytes) || bytes.includes(0))
    throw new UnknownPointer("Cannot verify Git pointer");
  let end = bytes.length;
  while (end && (bytes[end - 1] === 10 || bytes[end - 1] === 13)) end--;
  return bytes.toString("utf8", 0, end);
}

/** 保留 .git 及正反向关联的原始入口，不能提前折叠软链后的 ..。 */
function workspaceLink(commonDir: string, root: string, bare = false) {
  const paths: string[] = [];
  const entryOf = (file: string, prefix = "") => {
    const stat = userFs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (userFs.lstatSync(file).isSymbolicLink()) paths.push(file);
    if (stat.isDirectory()) return file;
    if (!stat.isFile()) return;
    const text = readGitPointer(file, stat.size);
    if (!text.startsWith(prefix) || text.length === prefix.length) return;
    const entry = gitPath(path.dirname(file), text.slice(prefix.length));
    paths.push(entry);
    return entry;
  };
  const entry = bare ? root : entryOf(path.join(root, ".git"), "gitdir: ");
  if (!entry) return;
  const own = bare ? root : userFs.realpathSync.native(entry);
  if (own === commonDir) return { root, own, paths, common: commonDir };

  // 私有登记可能被迁移后用软链指回，按实际 commondir 认仓库，不能只认父目录名。
  // 旧式 HEAD 软链指向共享引用，按私有目录展开时可能没有对应文件，交 Git 核实。
  const head = userFs.lstatSync(path.join(own, "HEAD"), { bigint: true, throwIfNoEntry: false });
  if (!head?.isFile() && !head?.isSymbolicLink()) return;
  const shared = entryOf(path.join(own, "commondir"));
  const common = shared ? userFs.realpathSync.native(shared) : own;
  if (
    !["objects", "refs"].every((name) =>
      userFs.statSync(gitPath(common, name), { throwIfNoEntry: false })?.isDirectory(),
    )
  )
    return;
  if (common === commonDir) {
    // Git 从工作区启动时不依赖反向登记。它即使循环，正向入口和配置也仍可能生效。
    try {
      entryOf(path.join(own, "gitdir"));
    } catch {
      throw new UnknownPointer("Cannot verify Git backlink");
    }
  }
  return { root, own, paths, common, head: version(head) };
}

/** null 表示无法核实，和没有 .git 入口区分。 */
function inspectLink(commonDir: string, root: string, bare = false) {
  try {
    return workspaceLink(commonDir, root, bare);
  } catch (error) {
    if (error instanceof UnknownPointer) return null;
    // 断开的 .git 或指向普通文件的 commondir 都不能遮住真正的工作树。
    if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw error;
  }
}

/** 记录可能的边界，包含同仓中看起来像登记、实际未被 Git 认可的目录。 */
function workspaceLinks(commonDir: string, workspaces: string[]) {
  const links = [];
  for (const workspace of [...new Set(workspaces)].sort()) {
    if (!workspace) continue;
    let current = workspaceFolder(workspace);
    const candidates = [];
    search: while (current && current !== commonDir) {
      for (const bare of [false, true]) {
        const link = inspectLink(commonDir, current, bare);
        if (link === undefined) continue;
        candidates.push(link);
        if (!link || link.own === commonDir) break search;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    if (candidates.some((item) => !item || item.common === commonDir)) links.push(candidates);
  }
  return links;
}

/** 在查询位置前取配置，等主目录和房间的 Git 查询都结束后再同步核对。 */
export async function checkoutConfig(
  { repo, commonDir }: Repository,
  root: string,
  git: Git,
  configured: string[],
  registered: string[],
) {
  const readLinks = (directories: string[]) =>
    workspaceLinks(commonDir, [repo, root, ...directories]);
  const observed = readLinks(configured);
  const links = [];
  const verified = new Map<string, boolean>([[commonDir, true]]);
  const roots = new Set<string>();
  let uncertain = false;
  for (const candidates of observed) {
    for (const link of candidates) {
      // 真正的内层仓库会挡住外层目录中无法读取的标记。
      if (!link) {
        uncertain = true;
        break;
      }
      // 只从本仓核实有歧义的标记，不在其他工作区执行 Git。同步复查时重比候选和 HEAD。
      if (!verified.has(link.own)) {
        const result = await git(repo, ["rev-parse", "--resolve-git-dir", link.own]);
        verified.set(link.own, result.code === 0);
      }
      if (!verified.get(link.own)) continue;
      if (link.common === commonDir && !roots.has(link.root)) {
        roots.add(link.root);
        links.push(link);
      }
      break;
    }
  }
  let gitDir = commonDir;
  if (root !== repo) {
    const own = await git(root, ["rev-parse", "--absolute-git-dir"]);
    if (own.code) throw new Error("Cannot identify checkout");
    gitDir = userFs.realpathSync.native(own.stdout.replace(/\r?\n$/, ""));
  }
  const linked = gitDir !== commonDir;
  const shared = path.join(commonDir, "config");
  const primary = path.join(commonDir, "config.worktree");
  const others = [...new Set([gitDir, ...links.map((link) => link.own)])].filter(
    (dir) => dir !== commonDir,
  );
  const local = (dir: string) => path.join(dir, "config.worktree");
  const originFiles = [shared, primary, ...(linked ? [local(gitDir)] : [])];
  const peerFiles = others.filter((dir) => dir !== gitDir).map(local);
  const files = [...originFiles, ...peerFiles];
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
  // 相对路径以该工作区的 Git 目录为基准。保留生效的入口，真实终点相同也可能依赖不同的软链。
  const primaryEntry = mainPath && gitPath(commonDir, mainPath);
  // 实际主工作区可以在存放 .git 的仓库目录之外，也可以有自己的 gitfile。
  const primaryRoot = primaryEntry ? userFs.realpathSync.native(primaryEntry) : repo;
  const readPrimary = () =>
    primaryRoot === repo ? undefined : inspectLink(commonDir, primaryRoot);
  const binding = readPrimary();
  // 其他房间的占用随刷新更新，不改变打开面板的房间及主仓库身份。
  const origin: string[] = [];
  const peers: string[] = [];
  // 未配置为房间的工作树也可能有独立入口。按登记分开保存，删除时才能只排除它自己。
  const privateEntries = new Map<string, { before: string | undefined; entry?: string }>();
  for (const link of links) {
    if (binding && link.root === primaryRoot) continue;
    const paths = link.root === root || link.root === repo ? origin : peers;
    paths.push(...link.paths);
  }
  if (primaryEntry) origin.push(primaryEntry);
  if (binding) origin.push(...binding.paths);
  let ownEntry: string | undefined;
  if (perWorktree) {
    for (const dir of others) {
      const file = local(dir);
      const value =
        (stamp(file) && (await config(git, repo, file, "--path", "core.worktree"))) ?? sharedPath;
      if (!value) continue;
      const entry = gitPath(dir, value);
      if (dir === gitDir) {
        ownEntry = entry;
        origin.push(entry);
      } else peers.push(entry);
    }
    for (const dir of registered) {
      if (others.includes(dir)) continue;
      const file = local(dir);
      const before = stamp(file);
      const value =
        (before && (await config(git, repo, file, "--path", "core.worktree"))) ?? sharedPath;
      privateEntries.set(dir, { before, ...(value ? { entry: gitPath(dir, value) } : {}) });
    }
  }
  // 只看生效的值，但配置文件本身也不能因清理变成断链。stat 跟随软链，单看终点版本无法区分入口。
  const linkedFile = (file: string) =>
    userFs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
  return {
    privateEntry: (dir: string) => privateEntries.get(dir)?.entry,
    entries: () => ({
      uncertain: uncertain || binding === null,
      origin: [...origin, ...originFiles.filter(linkedFile)],
      peers: [...peers, ...peerFiles.filter(linkedFile)],
    }),
    unchanged: (directories: string[], removed?: string) =>
      files.every((file, i) => stamp(file) === before[i]) &&
      [...privateEntries].every(
        ([dir, value]) => dir === removed || stamp(local(dir)) === value.before,
      ) &&
      isDeepStrictEqual(binding, readPrimary()) &&
      isDeepStrictEqual(observed, readLinks(directories)),
    matches: (own: string, main: string) =>
      gitDir === own &&
      (!primaryEntry || userFs.realpathSync.native(primaryEntry) === main) &&
      (!ownEntry || userFs.realpathSync.native(ownEntry) === root),
  };
}
