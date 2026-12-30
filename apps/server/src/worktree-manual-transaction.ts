import type { BigIntStats } from "node:fs";
import path from "node:path";
import { userFs as fs } from "./user-fs.js";

const stat = (name: string) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
const id = (s: BigIntStats) => `${s.dev}/${s.ino}/${s.birthtimeNs}`;
const stamp = (s: BigIntStats) => `${id(s)}/${s.ctimeNs}/${s.size}`;

/**
 * Git abort 也会按原路径 unlink，目录被换成软链时会撤掉另一仓库的锁。
 * prepare 前固定父目录，只认本次事务新建的那些锁。路径失效时终止本次 Git，
 * 等它退出再用固定的目录清锁。无法重新定位的锁宁可留下，不猜它被挪到了哪里。
 */
export function manualTransaction(paths: string[], required: string, privateLock?: string) {
  const parents = new Map<string, { id: string; at: string; fd?: number }>();
  const close = () => {
    for (const { fd } of parents.values()) if (fd !== undefined) fs.closeSync(fd);
    parents.clear();
  };
  const pin = (directory: string) => {
    const known = parents.get(directory);
    if (known) return known;
    const info = stat(directory);
    if (!info) return undefined; // packed 引用在 prepare 时才建目录
    if (!info.isDirectory() || !info.ino) throw new Error("Invalid lock parent");
    const parent: { id: string; at: string; fd?: number } = { id: id(info), at: directory };
    parents.set(directory, parent);
    if (process.platform === "linux") {
      parent.fd = fs.openSync(directory, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      parent.at = `/proc/self/fd/${parent.fd}`;
    } else if (process.platform === "darwin") {
      const volume = `/.vol/${info.dev}/${info.ino}`;
      if (fs.existsSync(volume)) parent.at = volume;
    }
    if (id(fs.statSync(parent.at, { bigint: true })) !== parent.id)
      throw new Error("Lock parent moved");
    return parent;
  };
  const candidates: string[] = [];
  try {
    for (const file of new Set(paths)) {
      pin(path.dirname(file));
      if (!stat(file)) candidates.push(file);
    }
  } catch (error) {
    close();
    throw error;
  }
  const locks: { file: string; at: string; stamp: string }[] = [];
  let prepared = false;
  let complete = false;
  return {
    prepared() {
      prepared = true;
      for (const file of candidates) {
        const parent = pin(path.dirname(file));
        if (!parent) continue;
        const at = path.join(parent.at, path.basename(file));
        const info = stat(at);
        if (info?.isFile()) locks.push({ file, at, stamp: stamp(info) });
      }
      complete = locks.some(({ file }) => file === required);
    },
    intact(releasing = false) {
      if (!prepared) return true;
      if (!complete || !locks.length) return false;
      try {
        return locks.every(({ file, stamp: expected }) => {
          const directory = path.dirname(file);
          const parent = stat(directory);
          // git worktree remove 已收走私有 Git 目录及它的 HEAD 锁。
          if (releasing && file === privateLock && !parent) return true;
          if (!parent?.isDirectory() || id(parent) !== parents.get(directory)?.id) return false;
          const info = stat(file);
          return info?.isFile() && stamp(info) === expected;
        });
      } catch {
        return false;
      }
    },
    discard() {
      for (const { file, at, stamp: expected } of locks) {
        try {
          const directory = path.dirname(file);
          const parent = fs.statSync(path.dirname(at), { bigint: true });
          if (id(parent) !== parents.get(directory)?.id) continue;
          const info = stat(at);
          if (info?.isFile() && stamp(info) === expected) fs.unlinkSync(at);
        } catch {
          // 目录可能已被 Git 移除。绝不回退到原路径去删。
        }
      }
    },
    close,
  };
}
