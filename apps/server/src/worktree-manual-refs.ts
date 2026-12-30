import path from "node:path";
import { userFs } from "./user-fs.js";
import { manualTransaction } from "./worktree-manual-transaction.js";

/** 手工工作树的分支和日志可能在另一仓库。要认的是每一级目录，不能跟着软链去认它指向的目录。 */
export function manualRefStore(commonDir: string, gitDir: string, format: string, refs: string[]) {
  const directories = new Set<string>();
  const files = new Set<string>();
  const add = (root: string, relative: string) => {
    const names = relative.split("/");
    const leaf = names.pop()!;
    let parent = root;
    for (const name of names) {
      parent = path.join(parent, name);
      directories.add(parent);
    }
    files.add(path.join(parent, leaf));
  };
  add(commonDir, "HEAD");
  if (format === "reftable") {
    // refs/heads 在这里可能只是个占位文件，实际引用和日志都在表里。
    add(commonDir, "reftable/tables.list");
  } else if (format === "files" || format === "--show-ref-format") {
    // 旧 Git 会原样输出不认识的选项。
    add(commonDir, "packed-refs");
    for (const ref of refs) {
      if (!ref.startsWith("refs/") || ref.includes("..") || ref.includes("\\"))
        throw new Error("Invalid ref");
      add(commonDir, ref);
      add(commonDir, `logs/${ref}`);
    }
  } else throw new Error("Unknown ref format");

  const stat = (file: string) => userFs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const directoryId = (directory: string) => {
    const info = stat(directory);
    if (!info) return undefined;
    if (!info.isDirectory() || !info.ino) throw new Error("Invalid ref directory");
    return `${info.dev}/${info.ino}/${info.birthtimeNs}`;
  };
  const ordinary = (file: string) => {
    const info = stat(file);
    if (info && !info.isFile()) throw new Error("Invalid ref file");
    return info;
  };
  // 引用后端由仓库配置决定。核对和提交之间若换了后端，不能继续按旧格式认路径。
  const version = (file: string) => {
    const info = ordinary(file);
    return info && `${info.dev}/${info.ino}/${info.birthtimeNs}/${info.ctimeNs}/${info.size}`;
  };
  const config = path.join(commonDir, "config");
  const initialConfig = version(config);
  const reftable = format === "reftable";
  const loose = refs.map((ref) => path.join(commonDir, ref));
  const packed = path.join(commonDir, "packed-refs");
  const tables = path.join(commonDir, "reftable", "tables.list");
  // 准备事务后仍可能有人绕过 Git 直接写引用，或在打包引用上新建同名松散引用。
  const versions = (reftable ? [tables] : [...loose, packed]).map(
    (file) => [file, version(file)] as const,
  );
  const identity = [...directories].map(
    (directory) => [directory, directoryId(directory)] as const,
  );
  const verify = (deleted = false) => {
    if (version(config) !== initialConfig) throw new Error("Repository configuration changed");
    for (const [directory, before] of identity) {
      const now = directoryId(directory);
      // 打包过的引用没有松散文件，Git 加锁会逐层建目录，删除成功后也可能收走空目录。
      if (before && before !== now && !(deleted && !now)) throw new Error("Ref directory changed");
    }
    for (const file of files) ordinary(file);
    if (!deleted && versions.some(([file, before]) => version(file) !== before))
      throw new Error("Ref changed");
  };
  const privateTable = path.join(gitDir, "reftable");
  const table = format === "reftable" ? directoryId(privateTable) : undefined;
  const head = path.join(gitDir, "HEAD");
  const lock = format === "reftable" ? path.join(privateTable, "tables.list.lock") : head + ".lock";
  // Git 事务会拦住正常的提交和切换。也防直接重写 HEAD（reftable 的私有表清单）绕过锁。
  const readHead = () => {
    let file = head;
    if (format === "reftable") {
      if (!table || table !== directoryId(privateTable))
        throw new Error("Invalid private ref store");
      ordinary(head);
      file = path.join(privateTable, "tables.list");
    }
    const info = ordinary(file);
    if (!info || info.size > 64n * 1024n) throw new Error("Invalid worktree HEAD");
    return userFs.readFileSync(file);
  };
  const initialHead = readHead();
  const checkCheckout = () => {
    verify();
    if (!initialHead.equals(readHead())) throw new Error("Worktree HEAD changed");
  };
  verify();
  return {
    format,
    identity: [format, identity, table],
    verify,
    checkCheckout,
    locked: () => stat(lock)?.isFile() === true,
    transaction(branch?: string) {
      const paths = reftable ? [tables + ".lock"] : loose.map((file) => file + ".lock");
      if (!branch) paths.push(lock);
      else if (!reftable) {
        const main = path.join(commonDir, "HEAD");
        if (
          refs.includes(
            userFs
              .readFileSync(main, "utf8")
              .trim()
              .replace(/^ref: +/, ""),
          )
        )
          paths.push(main + ".lock");
        paths.push(packed + ".new", packed + ".lock");
      }
      const required = branch ? (reftable ? tables : path.join(commonDir, branch)) + ".lock" : lock;
      return manualTransaction(paths, required, branch ? undefined : lock);
    },
  };
}

export type ManualRefStore = ReturnType<typeof manualRefStore>;
