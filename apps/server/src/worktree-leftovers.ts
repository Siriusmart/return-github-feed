import type { BigIntStats } from "node:fs";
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
/** 构建产物目录里最多看多少个条目；再多就当成挡住清理，让房主看过再删 */
const OUTPUT_SCAN_LIMIT = 20_000;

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

/** 源码里的 secrets.ts 编译出来就叫 secrets.js，不是密钥 */
const COMPILED = /\.(d\.)?[cm]?[jt]sx?(\.map)?$/i;

const REPOSITORY_NAMES = new Set([".git", ".hg", ".jj"]);

/** 这个目录是另一个仓库：有自己的 .git，或者本身就是裸仓库 */
function isRepository(names: string[]): boolean {
  return (
    names.some((name) => REPOSITORY_NAMES.has(name)) ||
    ["HEAD", "objects", "refs"].every((name) => names.includes(name))
  );
}

/**
 * 核对时看过的文件和目录当时的样子。核对要花时间，动手删之前再看一遍，这期间改过、多出来的都会露出来：
 * 目录里多一个或少一个条目，它自己的修改时间就会变
 */
export class Stamps {
  private readonly seen = new Map<string, string>();

  private static of(info: BigIntStats): string {
    return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join("/");
  }

  /** 目录要在列出内容之前记，列的时候冒出来的才看得到 */
  add(absolute: string, info: BigIntStats): void {
    this.seen.set(absolute, Stamps.of(info));
  }

  async unchanged(): Promise<boolean> {
    const entries = [...this.seen];
    for (let start = 0; start < entries.length; start += STAT_CONCURRENCY) {
      const same = await Promise.all(
        entries.slice(start, start + STAT_CONCURRENCY).map(async ([absolute, stamp]) => {
          const info = await userFsPromises
            .lstat(absolute, { bigint: true })
            .catch(() => undefined);
          return Boolean(info) && Stamps.of(info!) === stamp;
        }),
      );
      if (same.includes(false)) return false;
    }
    return true;
  }
}

/** 依赖目录里只看第一层：直接放在里面的本地配置，和 clone 进来调试的包 */
async function preciousDependencies(
  checkout: string,
  directory: string,
  stamps: Stamps,
): Promise<string[]> {
  const found: string[] = [];
  const pending = [directory];
  for (const relative of pending) {
    const absolute = path.join(checkout, relative);
    stamps.add(absolute, await userFsPromises.lstat(absolute, { bigint: true }));
    const entries = await userFsPromises.readdir(absolute, { withFileTypes: true });
    if (isRepository(entries.map((entry) => entry.name))) found.push(`${relative}/`);
    for (const entry of entries) {
      const child = `${relative}/${entry.name}`;
      if (entry.isFile() && isLocalOnly(child)) found.push(child);
      else if (entry.isDirectory() && entry.name.startsWith("@")) pending.push(child);
    }
    const packages = entries.filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith("@") && !entry.name.startsWith("."),
    );
    for (let start = 0; start < packages.length; start += STAT_CONCURRENCY) {
      const repositories = await Promise.all(
        packages.slice(start, start + STAT_CONCURRENCY).map(async ({ name }) => {
          const git = path.join(absolute, name, ".git");
          const info = await userFsPromises.lstat(git).catch(() => undefined);
          return info ? `${relative}/${name}/` : undefined;
        }),
      );
      found.push(...repositories.filter((item): item is string => Boolean(item)));
    }
  }
  return found;
}

/**
 * 依赖和构建产物能重新生成，清理时不挡、也不列出来。但里面可能混着删了找不回来的：本地配置、密钥、数据库、
 * 别的 Git 仓库。entries 是 git 给的这类路径，返回其中要让房主看到的；不跟随软链。
 */
export async function preciousInside(
  checkout: string,
  entries: string[],
  stamps: Stamps,
): Promise<string[]> {
  const found: string[] = [];
  for (const entry of entries) {
    const top = entry.replace(/\/$/, "");
    if (isLocalOnly(top)) {
      found.push(entry);
      continue;
    }
    if (!entry.endsWith("/")) continue;
    if (top.split("/").includes("node_modules")) {
      found.push(...(await preciousDependencies(checkout, top, stamps)));
      continue;
    }
    const inside: string[] = [];
    const pending = [top];
    let scanned = 0;
    while (pending.length) {
      const relative = pending.pop()!;
      const absolute = path.join(checkout, relative);
      stamps.add(absolute, await userFsPromises.lstat(absolute, { bigint: true }));
      const children = await userFsPromises.readdir(absolute, { withFileTypes: true });
      if (isRepository(children.map((child) => child.name))) {
        inside.push(`${relative}/`);
        continue;
      }
      for (const child of children) {
        const name = `${relative}/${child.name}`;
        if (child.isDirectory()) pending.push(name);
        else if (isLocalOnly(name) && !COMPILED.test(name)) inside.push(name);
      }
      scanned += children.length;
      if (scanned > OUTPUT_SCAN_LIMIT) break;
    }
    found.push(...(scanned > OUTPUT_SCAN_LIMIT ? [entry] : inside));
  }
  return found;
}

export type LeftoverScan =
  | { ok: true; leftovers: WorktreeLeftovers }
  /** repository：里面还有别的 Git 仓库，可能有没推送的提交；tooMany：文件太多，没法逐个核对 */
  | { ok: false; reason: "repository" | "tooMany"; path: string };

/**
 * 逐个走一遍会随任务目录删掉的忽略文件（entries 是 git 给的相对路径，目录带 `/`），不跟随软链。
 * 凭据绑定每个文件的路径、大小和修改时间：房主看完清单后又冒出来或改过的文件，不会被当成确认过的删掉。
 */
export async function scanLeftovers(
  checkout: string,
  entries: string[],
  stamps?: Stamps,
): Promise<LeftoverScan> {
  // 截图目录里挡住清理的是逐个文件列的，仓库要从它们的上级目录认
  const outside = new Set<string>();
  for (const entry of entries)
    for (let up = path.posix.dirname(entry.replace(/\/$/, "")); up !== ".";) {
      outside.add(up);
      up = path.posix.dirname(up);
    }
  for (const relative of outside)
    if (isRepository(await userFsPromises.readdir(path.join(checkout, relative))))
      return { ok: false, reason: "repository", path: relative };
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
          stamps?.add(absolute, info);
          const children = info.isDirectory() ? await userFsPromises.readdir(absolute) : undefined;
          return { relative, info, children };
        }),
      );
      for (const { relative, info, children } of found) {
        if (REPOSITORY_NAMES.has(path.posix.basename(relative)))
          return { ok: false, reason: "repository", path: path.posix.dirname(relative) };
        if (children) {
          if (isRepository(children)) return { ok: false, reason: "repository", path: relative };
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
