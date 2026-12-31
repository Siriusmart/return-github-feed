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
  const pin = (directory: string, at: string) => {
    const info = stat(at);
    if (!info) return false;
    if (!info.isDirectory() || !info.ino) throw new Error("Invalid lock parent");
    const parent: { id: string; at: string; fd?: number } = { id: id(info), at };
    if (process.platform === "linux") {
      parent.fd = fs.openSync(at, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      parent.at = `/proc/self/fd/${parent.fd}`;
    } else if (process.platform === "darwin") {
      const volume = `/.vol/${info.dev}/${info.ino}`;
      if (fs.existsSync(volume)) parent.at = volume;
    }
    try {
      if (id(fs.statSync(parent.at, { bigint: true })) !== parent.id)
        throw new Error("Lock parent moved");
    } catch (error) {
      if (parent.fd !== undefined) fs.closeSync(parent.fd);
      throw error;
    }
    parents.set(directory, parent);
    return true;
  };
  // 打包引用可能没有松散文件的父目录。先固定最近的现存祖先，按从外到内的顺序记下缺的层级。
  const missing = new Set<string>();
  const reserve = (directory: string) => {
    if (parents.has(directory) || missing.has(directory) || pin(directory, directory)) return;
    const above = path.dirname(directory);
    if (above === directory) throw new Error("Missing lock root");
    reserve(above);
    missing.add(directory);
  };
  const original = (directory: string) => {
    const parent = parents.get(directory);
    if (parent && id(fs.statSync(parent.at, { bigint: true })) === parent.id) return parent.at;
    throw new Error("Lost lock parent");
  };
  const candidates: string[] = [];
  try {
    for (const file of new Set(paths)) {
      reserve(path.dirname(file));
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
      // Git 建好目录到收到 prepare 回应之间，原路径可能已经指向别的仓库。
      // 只从已固定的目录往下找。认不清的跳过，其余能认出的锁仍要收回。
      let known = true;
      for (const directory of missing) {
        try {
          const at = path.join(original(path.dirname(directory)), path.basename(directory));
          if (!pin(directory, at)) known = false;
        } catch {
          known = false;
        }
      }
      for (const file of candidates) {
        try {
          const at = path.join(original(path.dirname(file)), path.basename(file));
          const info = stat(at);
          if (info?.isFile()) locks.push({ file, at, stamp: stamp(info) });
          else if (info) known = false;
        } catch {
          known = false;
        }
      }
      complete = known && locks.some(({ file }) => file === required);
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
          original(path.dirname(file));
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
