import type { BigIntStats } from "node:fs";
import path from "node:path";
import { userFs } from "./user-fs.js";

function identity(info: BigIntStats) {
  if (!info.ino) throw new Error("Cannot identify worktree registration");
  return `${info.dev}/${info.ino}/${info.birthtimeNs}`;
}

function folder(directory: string) {
  const info = userFs.lstatSync(directory, { bigint: true });
  if (!info.isDirectory()) throw new Error("Invalid worktree directory");
  return identity(info);
}

/** 保留路径本身的空白。软链后的 .. 要由文件系统按原顺序展开。 */
function pointer(file: string, prefix = "") {
  const entry = userFs.lstatSync(file, { bigint: true });
  // 工作树自身的 .git 必须是普通文件。私有登记里的 gitdir、commondir
  // 可以是软链，内容中的相对路径仍以登记目录为准。把链接和实际文件一起记下。
  const linked = !prefix && entry.isSymbolicLink();
  const source = linked ? userFs.realpathSync.native(file) : file;
  const info = linked ? userFs.lstatSync(source, { bigint: true }) : entry;
  if (!info.isFile() || info.size > 1024n * 1024n) throw new Error("Invalid worktree link");
  const text = userFs.readFileSync(source, "utf8").replace(/[\r\n]+$/, "");
  const target = text.slice(prefix.length);
  if (!text.startsWith(prefix) || !target || /[\r\n\uFFFD]/.test(target))
    throw new Error("Invalid worktree path");
  const raw = path.isAbsolute(target) ? target : path.dirname(file) + path.sep + target;
  return {
    ...(linked ? { link: identity(entry), source } : {}),
    id: identity(info),
    target,
    raw,
    real: userFs.realpathSync.native(raw),
  };
}

/** 目录和 .git 本身都没换过，中转软链也能让两个工作树交换登记。正反向入口、
 * 私有目录、公共仓库都必须仍然对应。读索引和检查浅克隆时使用这里认定的同一份登记。 */
export function pinRegistration(directory: string, commonDir: string) {
  const dotGit = path.join(directory, ".git");
  const read = () => {
    const forward = pointer(dotGit, "gitdir: ");
    const gitDir = forward.real;
    if (path.dirname(gitDir) !== path.join(commonDir, "worktrees"))
      throw new Error("Unexpected worktree registration");
    const back = pointer(path.join(gitDir, "gitdir"));
    const common = pointer(path.join(gitDir, "commondir"));
    if (
      common.real !== commonDir ||
      back.real !== dotGit ||
      path.basename(back.raw) !== ".git" ||
      !userFs.lstatSync(path.dirname(back.raw)).isDirectory()
    )
      throw new Error("Worktree registration mismatch");
    const marker = userFs.lstatSync(path.join(gitDir, "superhive-id"), {
      bigint: true,
      throwIfNoEntry: false,
    });
    const own = folder(gitDir);
    const key = JSON.stringify([
      folder(directory),
      forward,
      own,
      back,
      common,
      folder(commonDir),
      marker && `${identity(marker)}/${marker.ctimeNs}/${marker.size}`,
    ]);
    return { forward, own, key };
  };
  const { forward, own, key } = read();
  const gitDir = forward.real;
  return {
    gitDir,
    commonDir,
    key,
    // 逐项清理忽略文件时，assertInPlace 已比过 .git 文件版本。还要核对入口终点。
    linked() {
      try {
        return userFs.realpathSync.native(forward.raw) === gitDir && folder(gitDir) === own;
      } catch {
        return false;
      }
    },
    current() {
      try {
        return read().key === key;
      } catch {
        return false;
      }
    },
  };
}
