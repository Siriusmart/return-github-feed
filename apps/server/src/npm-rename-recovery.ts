import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync } from "node:fs";
import path from "node:path";

/** npm arborist 的 retire-path：从原目录的绝对路径确定性生成同级的临时目录名。 */
export function npmRetirePath(from: string): string {
  const hash = createHash("sha1")
    .update(from)
    .digest("base64")
    .replace(/[^a-zA-Z0-9]+/g, "")
    .slice(0, 8);
  return path.posix.resolve(path.posix.dirname(from), `.${path.posix.basename(from)}-${hash}`);
}

/** 只认 npm 自己的结构化 rename 错误；不把任意进程输出中的路径当作操作目标。 */
export function npmRenameCollision(output: string): { from: string; dest: string } | undefined {
  const fields = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^npm (?:error|ERR!) (code|syscall|path|dest) (.+)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const value = match[2]!;
    if (fields.has(key) && fields.get(key) !== value) return undefined;
    fields.set(key, value);
  }
  const from = fields.get("path");
  const dest = fields.get("dest");
  if (
    fields.get("code") !== "ENOTEMPTY" ||
    fields.get("syscall") !== "rename" ||
    !from ||
    !dest ||
    !path.posix.isAbsolute(from) ||
    path.posix.normalize(from) !== from ||
    dest !== npmRetirePath(from)
  )
    return undefined;
  return { from, dest };
}

function isPackageDir(dir: string, packageName: string): boolean {
  try {
    // lstat 不跟随末端符号链接；只接受真实目录及其普通 manifest。
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) return false;
    const manifest = path.join(dir, "package.json");
    const stat = lstatSync(manifest);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
    return name === packageName && typeof version === "string" && version.length > 0;
  } catch {
    return false;
  }
}

/**
 * 仅当报错的原目录恰是更新前探测到的 npm 包、且两个目录都是同名真实 npm 包时，
 * 把残留的 retire 目录原子挪入同文件系统的唯一备份目录。不删除任何文件、不动当前安装、bin 或配置。
 */
export function recoverNpmRenameCollision(
  collision: { from: string; dest: string },
  packageRoot: string,
  packageName: string,
): string | undefined {
  const { from, dest } = collision;
  if (
    from !== packageRoot ||
    dest !== npmRetirePath(from) ||
    !isPackageDir(from, packageName) ||
    !isPackageDir(dest, packageName)
  )
    return undefined;
  let backupDir: string | undefined;
  try {
    backupDir = mkdtempSync(path.join(path.dirname(from), ".superhive-npm-backup-"));
    const backup = path.join(backupDir, path.basename(from));
    renameSync(dest, backup);
    return backup;
  } catch {
    // 只清理由本次创建、仍为空的目录；残留包没搬走就原样保留。
    if (backupDir) {
      try {
        rmdirSync(backupDir);
      } catch {
        // 不覆盖、不递归删除。
      }
    }
    return undefined;
  }
}
