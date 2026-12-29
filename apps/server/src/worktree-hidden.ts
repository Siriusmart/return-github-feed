import { createHash } from "node:crypto";
import path from "node:path";
import { userFsPromises } from "./user-fs.js";

type RunGit = (cwd: string, args: string[], input?: string) => Promise<string>;
type Info = Awaited<ReturnType<typeof userFsPromises.lstat>>;

const STAT_CONCURRENCY = 16;

/**
 * 有没有被 Git 藏起来的本地修改。标了 assume-unchanged 或 skip-worktree 的文件改了以后，`git status` 说干净，
 * `git worktree remove` 也不拦，会直接丢掉。所以自己拿文件内容和暂存区比一遍；没有这种标记时只多跑一条很快的命令。
 */
export async function hiddenChanges(directory: string, git: RunGit): Promise<boolean> {
  // 小写的标记是 assume-unchanged，S 是 skip-worktree
  const flagged = (await git(directory, ["ls-files", "-v", "-z"]))
    .split("\0")
    .filter((entry) => /^(?:[a-z]|S) /.test(entry))
    .map((entry) => ({ file: entry.slice(2), sparse: entry[0]!.toUpperCase() === "S" }));
  if (!flagged.length) return false;

  const present: Array<{ file: string; info: Info }> = [];
  for (let start = 0; start < flagged.length; start += STAT_CONCURRENCY) {
    const found = await Promise.all(
      flagged.slice(start, start + STAT_CONCURRENCY).map(async ({ file, sparse }) => {
        const info = await userFsPromises
          .lstat(path.join(directory, file))
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
            return undefined;
          });
        return { file, sparse, info };
      }),
    );
    for (const { file, sparse, info } of found) {
      if (info) present.push({ file, info });
      // 稀疏检出的文件本来就不在磁盘上；别的不见了就是删过
      else if (!sparse) return true;
    }
  }
  if (!present.length) return false;

  const index = new Map(
    (await git(directory, ["ls-files", "-s", "-z"]))
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode = "", id = ""] = entry.slice(0, tab).split(" ");
        return [entry.slice(tab + 1), { mode, id }] as const;
      }),
  );
  const files: Array<{ file: string; id: string }> = [];
  for (const { file, info } of present) {
    const known = index.get(file);
    if (!known) return true;
    if (known.mode === "120000" && info.isSymbolicLink()) {
      const target = await userFsPromises.readlink(path.join(directory, file), "buffer");
      const id = createHash(known.id.length === 64 ? "sha256" : "sha1")
        .update(`blob ${target.length}\0`)
        .update(target)
        .digest("hex");
      if (id !== known.id) return true;
      continue;
    }
    const executable = (Number(info.mode) & 0o100) !== 0;
    if (
      !info.isFile() ||
      !known.mode.startsWith("100") ||
      (process.platform !== "win32" && executable !== (known.mode === "100755")) ||
      // hash-object 按行读文件名
      file.includes("\n")
    )
      return true;
    files.push({ file, id: known.id });
  }
  if (!files.length) return false;
  // 和提交时一样先过换行、LFS 这类转换，再算对象号
  const ids = await git(
    directory,
    ["hash-object", "--stdin-paths"],
    files.map(({ file }) => `${file}\n`).join(""),
  );
  const current = ids.split("\n");
  return files.some(({ id }, position) => current[position] !== id);
}
