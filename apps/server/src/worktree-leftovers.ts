import { createHash } from "node:crypto";
import path from "node:path";
import type { WorktreeLeftovers } from "@superhive/protocol";
import { isSensitivePath } from "./workspace-files.js";
import { userFsPromises } from "./user-fs.js";

/** 清单和本地配置各最多列几条；其余只给数量 */
const LIST_LIMIT = 50;
/** 打包产物里一个目录就可能有几万个文件。再多就不逐个核对，也不让一键删 */
const SCAN_LIMIT = 200_000;
/** 同时读几个文件的信息：不占满线程池，别的请求照常能读盘 */
const STAT_CONCURRENCY = 16;

/** 密钥之外，删了同样找不回来的：各种 .local 配置、环境变量文件和本地数据库 */
const LOCAL_ONLY = [
  /\.local(\.[^.]+)?$/i,
  /^local\.(properties|settings\.json|ya?ml|toml)$/i,
  /^\.(envrc|dev\.vars)(\..+)?$/i,
  /\.(db|sqlite3?)$/i,
];

export function isLocalOnly(relative: string): boolean {
  const name = path.posix.basename(relative);
  return isSensitivePath(relative) || LOCAL_ONLY.some((pattern) => pattern.test(name));
}

export type LeftoverScan =
  | { ok: true; leftovers: WorktreeLeftovers }
  /** repository：里面还有别的 Git 仓库，可能有没推送的提交；tooMany：文件太多，没法逐个核对 */
  | { ok: false; reason: "repository" | "tooMany"; path: string };

/**
 * 逐个走一遍会随任务目录删掉的忽略文件（entries 是 git 给的相对路径，目录带 `/`），不跟随软链。
 * 凭据绑定每个文件的路径、大小和修改时间：房主看完清单后又冒出来或改过的文件，不会被当成确认过的删掉。
 */
export async function scanLeftovers(checkout: string, entries: string[]): Promise<LeftoverScan> {
  const items: WorktreeLeftovers["items"] = [];
  const sensitive: string[] = [];
  const lines: string[] = [];
  let scanned = 0;
  let files = 0;
  let bytes = 0;
  for (const entry of [...new Set(entries)].sort()) {
    const item = { path: entry, files: 0, bytes: 0 };
    const pending = [entry.replace(/\/$/, "")];
    while (pending.length) {
      const batch = pending.splice(-STAT_CONCURRENCY);
      scanned += batch.length;
      if (scanned > SCAN_LIMIT) return { ok: false, reason: "tooMany", path: entry };
      const found = await Promise.all(
        batch.map(async (relative) => {
          const absolute = path.join(checkout, relative);
          const info = await userFsPromises.lstat(absolute, { bigint: true });
          const children = info.isDirectory() ? await userFsPromises.readdir(absolute) : undefined;
          return { relative, info, children };
        }),
      );
      for (const { relative, info, children } of found) {
        if (path.posix.basename(relative) === ".git")
          return { ok: false, reason: "repository", path: path.posix.dirname(relative) };
        if (children) {
          lines.push(`${relative}/`);
          for (const name of children) pending.push(`${relative}/${name}`);
          continue;
        }
        lines.push(`${relative}\0${info.mode}\0${info.size}\0${info.mtimeNs}`);
        item.files++;
        item.bytes += Number(info.size);
        if (isLocalOnly(relative)) sensitive.push(relative);
      }
    }
    files += item.files;
    bytes += item.bytes;
    items.push(item);
  }
  sensitive.sort();
  return {
    ok: true,
    leftovers: {
      items: items.slice(0, LIST_LIMIT),
      omitted: Math.max(0, items.length - LIST_LIMIT),
      files,
      bytes,
      sensitive: sensitive.slice(0, LIST_LIMIT),
      sensitiveOmitted: Math.max(0, sensitive.length - LIST_LIMIT),
      confirmation: createHash("sha256").update(JSON.stringify(lines.sort())).digest("hex"),
    },
  };
}
