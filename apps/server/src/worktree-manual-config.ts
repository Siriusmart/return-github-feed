import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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

/** 从逐段展开后的终点找最近的 Git 入口。归档后末几层可能已经不存在。 */
function workspaceRoot(workspace: string) {
  let current = workspace;
  for (;;) {
    try {
      if (userFs.statSync(current, { throwIfNoEntry: false })?.isDirectory()) break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
  for (;;) {
    const has = (file: string) =>
      userFs.lstatSync(path.join(current, file), { throwIfNoEntry: false });
    if (has(".git")) return current;
    const parent = path.dirname(current);
    if (
      parent === current ||
      (has("HEAD") && (has("commondir") || (has("objects") && has("refs"))))
    )
      return;
    current = parent;
  }
}

/** 同仓其他房间和 Agent 也依赖自己工作树的正反向关联。保留原始基准和软链，不在其他仓库执行 Git。 */
function workspaceLinks(commonDir: string, workspaces: string[]) {
  const roots = new Set<string>();
  for (const workspace of new Set(workspaces)) {
    if (!workspace) continue;
    const root = workspaceRoot(workspace);
    if (root) roots.add(root);
  }
  const links = [];
  for (const root of [...roots].sort()) {
    const paths: string[] = [];
    const entryOf = (file: string, prefix = "") => {
      const stat = userFs.statSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      if (userFs.lstatSync(file).isSymbolicLink()) paths.push(file);
      if (stat.isDirectory()) return file;
      if (!stat.isFile() || stat.size > 64 * 1024) return;
      const text = userFs.readFileSync(file, "utf8").replace(/[\r\n]+$/, "");
      if (!text.startsWith(prefix) || text.length === prefix.length) return;
      const entry = gitPath(path.dirname(file), text.slice(prefix.length));
      paths.push(entry);
      return entry;
    };
    let own: string | undefined;
    try {
      const entry = entryOf(path.join(root, ".git"), "gitdir: ");
      if (entry) own = userFs.realpathSync.native(entry);
    } catch {
      // 无法进入的其他仓库不应阻止本仓清理。工作区字符串本身仍由占用检查保护。
      continue;
    }
    if (!own) continue;
    if (own !== commonDir) {
      if (path.dirname(own) !== path.join(commonDir, "worktrees")) continue;
      entryOf(path.join(own, "commondir"));
      entryOf(path.join(own, "gitdir"));
    }
    if (paths.length) links.push({ root, own, paths });
  }
  return links;
}

/** 在查询位置前取配置，等主目录和房间的 Git 查询都结束后再同步核对。 */
export async function checkoutConfig(
  { repo, commonDir }: Repository,
  root: string,
  git: Git,
  configured: string[],
) {
  const readLinks = (directories: string[]) =>
    workspaceLinks(commonDir, [repo, root, ...directories]);
  const links = readLinks(configured);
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
  // 其他房间的占用随刷新更新，不改变打开面板的房间及主仓库身份。
  const origin: string[] = [];
  const peers: string[] = [];
  for (const link of links) {
    const paths = link.root === root || link.root === repo ? origin : peers;
    paths.push(...link.paths);
  }
  if (primaryEntry) origin.push(primaryEntry);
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
  }
  // 只看生效的值，但配置文件本身也不能因清理变成断链。stat 跟随软链，单看终点版本无法区分入口。
  const linkedFile = (file: string) =>
    userFs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
  return {
    entries: () => ({
      origin: [...origin, ...originFiles.filter(linkedFile)],
      peers: [...peers, ...peerFiles.filter(linkedFile)],
    }),
    unchanged: (directories: string[]) =>
      files.every((file, i) => stamp(file) === before[i]) &&
      isDeepStrictEqual(links, readLinks(directories)),
    matches: (own: string, main: string) =>
      gitDir === own &&
      (!primaryEntry || userFs.realpathSync.native(primaryEntry) === main) &&
      (!ownEntry || userFs.realpathSync.native(ownEntry) === root),
  };
}
