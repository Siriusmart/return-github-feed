import path from "node:path";
import { branchName, foldName } from "./git-names.js";
import { userFsPromises } from "./user-fs.js";

type Git = typeof import("./worktrees.js").worktreeGit;

/**
 * for-each-ref 会跳过损坏的引用，不能用列表里缺少某个分支来证明它已删除。
 * 核销登记须匹配原提交。手工清理只报告同名分支是否还在，传 null 也接受新的提交。
 */
export async function removalBranchState(
  repo: string,
  branch: string,
  expectedHead: string | null,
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
      return head.code === 0 &&
        !head.stderr &&
        (expectedHead === null || head.stdout.trim() === expectedHead)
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
    // 只去掉 Git 的行结束符。目录名末尾的空白也属于已核对的实际路径。
    const [format, commonDir, extra] = location.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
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

/** 普通格式：引用都是文件。悬空的别名也在里面，git 的各种列表都不列悬空的 */
async function aliasInFiles(gitDir: string, commonDir: string, branch: string): Promise<boolean> {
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
  // HEAD、ORIG_HEAD 这类放在最外层，名字随便起，只要是大写；其余的都在 refs 里
  const files = (await readdir(gitDir, { withFileTypes: true }).catch(missing))
    .filter((entry) => !entry.isDirectory() && /^[A-Z_-]+$/.test(entry.name))
    .map((entry) => path.join(gitDir, entry.name));
  const pending = [path.join(gitDir, "refs")];
  for (let directory = pending.pop(); directory; directory = pending.pop())
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(missing))
      (entry.isDirectory() ? pending : files).push(path.join(directory, entry.name));
  for (const file of files)
    if (await pointsAtIt(file).catch((error: NodeJS.ErrnoException) => missing(error).length > 0))
      return true;
  return false;
}

/** reftable 里写长度的办法：每字节七位，高位在前，除了最后一个字节都带进位标记 */
function varint(value: number): number[] {
  const bytes = [value & 0x7f];
  for (let rest = value >> 7; rest > 0; rest >>= 7) bytes.unshift(0x80 | (--rest & 0x7f));
  return bytes;
}

/**
 * reftable 格式：引用在几张表里，没有命令能列全（MY_ALIAS 这种名字、悬空的都不列），所以直接在表里找
 * 「长度 + refs/heads/分支名」，别名记录就是这么存的，也没有压缩。已经改走、还没合并掉的旧记录也算，宁可多留一条分支
 */
async function aliasInTables(gitDir: string, branch: string): Promise<boolean> {
  const directory = path.join(gitDir, "reftable");
  const target = Buffer.from(`refs/heads/${branch}`);
  const record = Buffer.concat([Buffer.from(varint(target.length)), target]);
  for (let attempt = 0; ; attempt++) {
    const list = await userFsPromises
      .readFile(path.join(directory, "tables.list"), "utf8")
      .catch((error: NodeJS.ErrnoException) => missing(error).join());
    try {
      for (const name of list.split("\n").filter(Boolean)) {
        const table = await userFsPromises.readFile(path.join(directory, name));
        for (let at = table.indexOf(record); at > 0; at = table.indexOf(record, at + 1))
          // 前一个字节还带着进位标记的，是分支自己那条记录的名字，只是数字碰巧一样
          if (!(table[at - 1]! & 0x80)) return true;
      }
      return false;
    } catch (error) {
      // 刚好碰上 Git 在合并这几张表，重新看有哪些
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt === 3) throw error;
    }
  }
}

/**
 * 仓库里有没有别名（符号引用）指着这条分支。每个工作目录都有只属于自己的（HEAD、refs/worktree/、refs/bisect/ 这些），
 * 从主工作区列不出来，所以挨个 Git 目录去翻。翻不了的抛错，由调用方留着分支
 */
export async function aliased(commonDir: string, branch: string): Promise<boolean> {
  const linked = await userFsPromises.readdir(path.join(commonDir, "worktrees")).catch(missing);
  for (const gitDir of [commonDir, ...linked.map((id) => path.join(commonDir, "worktrees", id))])
    if ((await aliasInFiles(gitDir, commonDir, branch)) || (await aliasInTables(gitDir, branch)))
      return true;
  return false;
}
