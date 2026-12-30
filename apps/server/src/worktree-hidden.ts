import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readableName } from "./git-names.js";
import { userFs, userFsPromises } from "./user-fs.js";
import {
  type RemainingVersions,
  matchesOpenedFile,
  stampOf,
  UnexpectedFile,
} from "./worktree-leftovers.js";

type RunGit = (
  cwd: string,
  args: string[],
  input?: string,
  encoding?: "utf8" | "latin1",
) => Promise<string>;

const STAT_CONCURRENCY = 16;
/** 一条命令最多带多长的文件名：Windows 的命令行上限是 32K */
const ARGUMENT_LIMIT = 8_000;

async function copyIndex(index: string, version: string, target: FileHandle) {
  const source = await userFsPromises.open(
    index,
    userFs.constants.O_RDONLY | userFs.constants.O_NONBLOCK,
  );
  try {
    const opened = await source.stat({ bigint: true });
    if (
      !opened.isFile() ||
      (process.platform === "win32"
        ? !matchesOpenedFile(version, opened)
        : stampOf(opened) !== version)
    )
      throw new UnexpectedFile("");
    await target.writeFile(source.createReadStream({ autoClose: false }));
  } finally {
    await source.close();
  }
}

/** 等进程关闭或重试期间，临时目录和副本都可能已被换掉。只动自己创建的那两个条目。 */
function assertSnapshotEntry(file: string, before: BigIntStats) {
  const now = userFs.lstatSync(file, { bigint: true });
  if (
    !now.ino ||
    now.isSymbolicLink() ||
    now.ino !== before.ino ||
    now.birthtimeNs !== before.birthtimeNs ||
    // Windows 按句柄和按路径取得的 dev 可能不同。
    ((now.isDirectory() || process.platform !== "win32") && now.dev !== before.dev)
  )
    throw new Error("Temporary Git index path changed");
}

/** 身份核对和删除之间不能让出事件循环。只在占用时异步退避，下次再从核对开始。 */
async function retryBusy(remove: () => undefined) {
  for (let attempt = 0; ; attempt++) {
    try {
      remove();
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 3 || !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(code ?? ""))
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

/**
 * 即使核对前后看到的 index 是同一个，运行 ls-files 时也可能碰上临时改向的软链。
 * 从核实过的文件句柄流式复制一次，末次 status、ls-files 和 hash-object 共用这份只读快照。
 * 真实索引仍要留到清理进度登记后同步复核，不能漏掉后来才加的标记。
 */
export async function withIndexSnapshot<T>(
  gitDir: string,
  read: (file: string, track: (closed: Promise<void>) => void) => Promise<T>,
) {
  const index = path.join(gitDir, "index");
  const version = () => {
    const opts = { bigint: true, throwIfNoEntry: false } as const;
    const info = userFs.statSync(index, opts);
    // 空提交的 --no-checkout 工作树可能没有索引。真正缺失和悬空软链要分开处理。
    if (!info && !userFs.lstatSync(index, opts)) return undefined;
    if (!info?.isFile() || !info.ino) throw new UnexpectedFile("");
    return stampOf(info);
  };
  const before = version();
  const checkIndex = () => {
    if (version() !== before) throw new UnexpectedFile("");
  };
  const dir = await userFsPromises.mkdtemp(path.resolve(tmpdir(), "hive-index-"));
  const file = path.join(dir, "index");
  const folder = userFs.lstatSync(dir, { bigint: true });
  if (!folder.isDirectory() || !folder.ino)
    throw new Error("Invalid temporary Git index directory");
  let created: BigIntStats | undefined;
  const checkSnapshot = () => {
    assertSnapshotEntry(dir, folder);
    if (created) assertSnapshotEntry(file, created);
  };
  const pending = new Set<Promise<void>>();
  const track = (closed: Promise<void>) => {
    pending.add(closed);
    void closed.then(() => pending.delete(closed));
  };
  const dispose = async () => {
    await Promise.all(pending);
    if (created)
      await retryBusy(() => {
        checkSnapshot();
        userFs.unlinkSync(file);
      });
    await retryBusy(() => {
      assertSnapshotEntry(dir, folder);
      userFs.rmdirSync(dir);
    });
  };
  let value: T;
  try {
    if (before) {
      const target = await userFsPromises.open(file, "wx", 0o600);
      try {
        created = await target.stat({ bigint: true });
        await copyIndex(index, before, target);
      } finally {
        await target.close();
      }
    }
    checkSnapshot();
    checkIndex();
    value = await read(file, track);
  } catch (error) {
    // 超时或超限会在 close 前报错。让请求和仓库锁先返回，最后一个读取进程关闭后再收尾。
    const cleanup = dispose().catch((failure) => {
      console.warn("[worktree] 清理临时 Git 索引失败", failure);
    });
    if (!pending.size) await cleanup;
    throw error;
  }
  // 查询成功也要等清理成功，才能继续删除。
  await dispose();
  return { value, checkIndex };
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
