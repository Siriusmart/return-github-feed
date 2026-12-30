import path from "node:path";
import { userFs } from "./user-fs.js";
import { manualTransaction } from "./worktree-manual-transaction.js";

/** 手工工作树的分支和日志可能在另一仓库。要认的是每一级目录，不能跟着软链去认它指向的目录。 */
export function manualRefStore(commonDir: string, gitDir: string, format: string, names: string[]) {
  const refs = new Set(names);
  const head = path.join(gitDir, "HEAD");
  const stat = (file: string) => userFs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const ordinary = (file: string) => {
    const info = stat(file);
    if (info && !info.isFile()) throw new Error("Invalid ref file");
    return info;
  };
  const stamp = (info: ReturnType<typeof ordinary>) =>
    info && `${info.dev}/${info.ino}/${info.birthtimeNs}/${info.ctimeNs}/${info.size}`;
  const version = (file: string) => stamp(ordinary(file));
  const versions = new Map<string, string | undefined>();
  const directories = new Set<string>();
  const files = new Set<string>();
  const add = (root: string, relative: string) => {
    const names = relative.split("/");
    const leaf = names.pop()!;
    let parent = root;
    for (const name of names) {
      parent = path.join(parent, name);
      const info = stat(parent);
      if (info && !info.isDirectory()) throw new Error("Invalid ref directory");
      directories.add(parent);
    }
    files.add(path.join(parent, leaf));
  };
  // Git 的 %(symref) 只列最终指向，但文件后端会为中间每一级符号引用也加锁。
  // 读之前先记版本，后续复查若已经改向就不能再使用这组路径。
  const follow = (file: string) => {
    const info = ordinary(file);
    if (file !== head) versions.set(file, stamp(info));
    if (!info) return;
    if (info.size > 64n * 1024n) throw new Error("Invalid reference size");
    const bytes = userFs.readFileSync(file);
    const text = bytes.toString("utf8");
    if (text.startsWith("ref:")) refs.add(text.slice(4).trim());
    return bytes;
  };
  let looseHead: Buffer | undefined;
  add(commonDir, "HEAD");
  if (format === "reftable") {
    // refs/heads 在这里可能只是个占位文件，实际引用和日志都在表里。
    add(commonDir, "reftable/tables.list");
  } else if (format === "files" || format === "--show-ref-format") {
    // 旧 Git 会原样输出不认识的选项。
    add(commonDir, "packed-refs");
    looseHead = follow(head);
    if (!looseHead) throw new Error("Missing worktree HEAD");
    // 遍历 Set 时会继续访问新加入的目标。限制总量，避免异常引用链拖住清理。
    for (const ref of refs) {
      if (
        refs.size > (names.length + 1) * 6 ||
        !ref.startsWith("refs/") ||
        ref.includes("..") ||
        /[\\\s\0\uFFFD]|\/\.|\/\/|\/$/.test(ref) ||
        /^refs\/(?:worktree|bisect|rewritten)\//.test(ref)
      )
        throw new Error("Invalid ref");
      add(commonDir, ref);
      add(commonDir, `logs/${ref}`);
      follow(path.join(commonDir, ref));
    }
  } else throw new Error("Unknown ref format");

  const directoryId = (directory: string) => {
    const info = stat(directory);
    if (!info) return undefined;
    if (!info.isDirectory() || !info.ino) throw new Error("Invalid ref directory");
    return `${info.dev}/${info.ino}/${info.birthtimeNs}`;
  };
  // 引用后端由仓库配置决定。核对和提交之间若换了后端，不能继续按旧格式认路径。
  const config = path.join(commonDir, "config");
  const initialConfig = version(config);
  const reftable = format === "reftable";
  const loose = [...refs].map((ref) => path.join(commonDir, ref));
  const packed = path.join(commonDir, "packed-refs");
  const tables = path.join(commonDir, "reftable", "tables.list");
  // 准备事务后仍可能有人绕过 Git 直接写引用，或在打包引用上新建同名松散引用。
  const shared = reftable ? tables : packed;
  versions.set(shared, version(shared));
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
    if (!deleted)
      for (const [file, before] of versions)
        if (version(file) !== before) throw new Error("Ref changed");
  };
  const privateTable = path.join(gitDir, "reftable");
  const table = format === "reftable" ? directoryId(privateTable) : undefined;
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
  const initialHead = looseHead ?? readHead();
  const checkCheckout = () => {
    verify();
    if (!initialHead.equals(readHead())) throw new Error("Worktree HEAD changed");
  };
  checkCheckout();
  return {
    format,
    identity: [format, identity, table, [...refs].sort()],
    verify,
    checkCheckout,
    locked: () => stat(lock)?.isFile() === true,
    transaction(branch?: string) {
      const paths = reftable ? [tables + ".lock"] : loose.map((file) => file + ".lock");
      if (!branch) paths.push(lock);
      else if (!reftable) {
        const main = path.join(commonDir, "HEAD");
        if (
          refs.has(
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
