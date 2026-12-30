import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { readableName } from "./git-names.js";
import { userFs, userFsPromises } from "./user-fs.js";
import { type RemainingVersions, stampOf, UnexpectedFile } from "./worktree-leftovers.js";

type RunGit = (
  cwd: string,
  args: string[],
  input?: string,
  encoding?: "utf8" | "latin1",
) => Promise<string>;

const STAT_CONCURRENCY = 16;
/** 一条命令最多带多长的文件名：Windows 的命令行上限是 32K */
const ARGUMENT_LIMIT = 8_000;

/** ls-files 列完后也有人可能刚给普通文件打上标记。只核对这个工作树自己的索引。 */
export function watchIndex(gitDir: string): () => void {
  const index = path.join(gitDir, "index");
  const version = () => {
    const info = userFs.statSync(index, { bigint: true, throwIfNoEntry: false });
    return info && stampOf(info);
  };
  const before = version();
  return () => {
    if (version() !== before) throw new UnexpectedFile("");
  };
}

/**
 * 有没有被 Git 藏起来的本地修改。标了 assume-unchanged 或 skip-worktree 的文件改了以后，`git status` 说干净，
 * `git worktree remove` 也不拦，会直接丢掉。所以自己拿文件内容和暂存区比一遍；没有这种标记时只多跑一条很快的命令。
 */
export async function hiddenChanges(
  directory: string,
  git: RunGit,
  versions?: RemainingVersions,
): Promise<boolean> {
  // 小写的标记是 assume-unchanged，S 是 skip-worktree
  const flagged = (await git(directory, ["ls-files", "-v", "-z"], undefined, "latin1"))
    .split("\0")
    .filter((entry) => /^(?:[a-z]|S) /.test(entry))
    .map((entry) => ({ raw: entry.slice(2), sparse: entry[0]!.toUpperCase() === "S" }));
  if (!flagged.length) return false;

  const present: Array<{ raw: string; file: string; info: BigIntStats }> = [];
  for (let start = 0; start < flagged.length; start += STAT_CONCURRENCY) {
    const found = await Promise.all(
      flagged.slice(start, start + STAT_CONCURRENCY).map(async ({ raw, sparse }) => {
        const file = readableName(raw);
        const info =
          file !== undefined &&
          (await userFsPromises
            .lstat(path.join(directory, file), { bigint: true })
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
              return undefined;
            }));
        return { raw, file, sparse, info };
      }),
    );
    for (const { raw, file, sparse, info } of found) {
      // 名字解不出来就没法核对，当成改过
      if (file === undefined || info === false) return true;
      if (info) {
        // hash-object 和 readlink 之前的身份及版本。原位改写不会改变父目录。
        versions?.set(file, { stamp: stampOf(info) });
        present.push({ raw, file, info });
      }
      // 稀疏检出的文件本来就不在磁盘上；别的不见了就是删过
      else if (!sparse) return true;
    }
  }
  if (!present.length) return false;

  const index = new Map(
    (await git(directory, ["ls-files", "-s", "-z"], undefined, "latin1"))
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode = "", id = ""] = entry.slice(0, tab).split(" ");
        return [entry.slice(tab + 1), { mode, id }] as const;
      }),
  );
  const files: Array<{ file: string; id: string }> = [];
  for (const { raw, file, info } of present) {
    const known = index.get(raw);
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
      (process.platform !== "win32" && executable !== (known.mode === "100755"))
    )
      return true;
    files.push({ file, id: known.id });
  }
  // 和提交时一样先过换行、LFS 这类转换，再算对象号。文件名走参数：--stdin-paths 会把带引号的名字当成转义
  for (let start = 0; start < files.length;) {
    const batch: typeof files = [];
    for (let length = 0; start < files.length; start++) {
      length += files[start]!.file.length + 1;
      if (batch.length && length > ARGUMENT_LIMIT) break;
      batch.push(files[start]!);
    }
    const ids = (
      await git(directory, ["hash-object", "--", ...batch.map(({ file }) => file)])
    ).split("\n");
    if (batch.some(({ id }, position) => ids[position] !== id)) return true;
  }
  return false;
}
