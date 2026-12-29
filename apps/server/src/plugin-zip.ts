import { inflateRawSync } from "node:zlib";
import {
  isAllowedPluginFileExt,
  isSafePluginRelativePath,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MARKET_MAX_FILE_BYTES,
  PLUGIN_MARKET_MAX_FILES,
  PLUGIN_MARKET_MAX_TOTAL_BYTES,
} from "@superhive/protocol";
import { PluginError } from "./plugins.js";

/**
 * 零依赖安全 ZIP 读取器（仅用于导入插件包）：
 * - 按 Central Directory 解析条目，拒绝加密、多卷、Zip64、软链与路径逃逸（Zip Slip）；
 * - 解压使用 `inflateRawSync(..., { maxOutputLength })` 防止 ZIP 炸弹耗尽内存；
 * - 逐文件校验 CRC-32、文件数、单文件与总大小以及扩展名白名单；
 * - 自动忽略 macOS 压缩产生的 `__MACOSX/` 与 `.DS_Store`，并自动剥离单层顶层包装目录。
 */

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_CD_ENTRIES = 512;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

type RawZipEntry = {
  rawPath: string;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
};

function findEocd(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - (65535 + 22));
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buf.length) return offset;
    }
  }
  return -1;
}

function isMacJunk(rawPath: string): boolean {
  const parts = rawPath.split("/");
  return parts[0] === "__MACOSX" || parts.at(-1) === ".DS_Store";
}

function isSkippableRepoMeta(relative: string): boolean {
  const parts = relative.split("/");
  if (parts.some((part) => part === "node_modules" || part === ".git" || part === ".github")) {
    return true;
  }
  const base = parts.at(-1) ?? "";
  if (base === ".DS_Store" || base === ".gitignore" || base === ".npmignore") return true;
  if (parts.length === 1 && /^LICENSE(?:\.(?:txt|md))?$/i.test(base)) return true;
  return false;
}

function validateRawEntryPath(rawPath: string): void {
  if (!rawPath || rawPath.length > 300 || CONTROL.test(rawPath) || rawPath.includes("\\")) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `ZIP 包含非法路径：${rawPath}`);
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `ZIP 包含绝对路径：${rawPath}`);
  }
  const parts = rawPath.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `ZIP 包含危险路径逃逸：${rawPath}`);
  }
}

export function extractPluginZip(archive: Buffer): Array<{ path: string; data: Buffer }> {
  if (archive.length < 22) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "上传的文件不是有效的 ZIP 压缩包。");
  }
  if (archive.length > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "ZIP 压缩包超过 5 MiB 大小限制。");
  }

  const eocdOffset = findEocd(archive);
  if (eocdOffset < 0) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "无法识别 ZIP 目录结构。");
  }
  const diskNum = archive.readUInt16LE(eocdOffset + 4);
  const cdDisk = archive.readUInt16LE(eocdOffset + 6);
  const totalEntries = archive.readUInt16LE(eocdOffset + 10);
  const cdSize = archive.readUInt32LE(eocdOffset + 12);
  const cdOffset = archive.readUInt32LE(eocdOffset + 16);

  if (
    diskNum !== 0 ||
    cdDisk !== 0 ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "不支持分卷或 Zip64 格式的压缩包。");
  }
  if (totalEntries > MAX_CD_ENTRIES) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "ZIP 内条目数量超出安全限制。");
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "ZIP 目录边界损坏。");
  }

  const rawEntries: RawZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || archive.readUInt32LE(cursor) !== CD_SIG) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "ZIP 中央目录记录损坏。");
    }
    const versionMadeBy = archive.readUInt16LE(cursor + 4);
    const flags = archive.readUInt16LE(cursor + 8);
    const method = archive.readUInt16LE(cursor + 10);
    const crc = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const nameLen = archive.readUInt16LE(cursor + 28);
    const extraLen = archive.readUInt16LE(cursor + 30);
    const commentLen = archive.readUInt16LE(cursor + 32);
    const externalAttr = archive.readUInt32LE(cursor + 38);
    const localHeaderOffset = archive.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "ZIP 条目元数据越界。");
    }
    const rawPath = archive.subarray(nameStart, nameEnd).toString("utf8");
    cursor = nameEnd + extraLen + commentLen;

    if (flags & 0x1) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "不支持加密的 ZIP 压缩包。");
    }
    // 跳过目录条目
    if (rawPath.endsWith("/")) continue;
    if (isMacJunk(rawPath)) continue;

    // 拦截 Unix（3）与 macOS/OSX Darwin（19）符号链接
    const creatorOs = versionMadeBy >> 8;
    const isPosix = creatorOs === 3 || creatorOs === 19;
    const mode = (externalAttr >>> 16) & 0o170000;
    if (isPosix && mode === 0o120000) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `ZIP 不允许包含软链：${rawPath}`);
    }

    validateRawEntryPath(rawPath);
    if (method !== 0 && method !== 8) {
      throw new PluginError(
        "PLUGIN_MARKET_INTEGRITY_FAILED",
        `不支持的 ZIP 压缩方式（${method}）：${rawPath}`,
      );
    }
    if (uncompressedSize > PLUGIN_MARKET_MAX_FILE_BYTES) {
      throw new PluginError(
        "PLUGIN_MARKET_INTEGRITY_FAILED",
        `ZIP 内文件 ${rawPath} 超过单个文件 1 MiB 上限。`,
      );
    }
    rawEntries.push({
      rawPath,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  if (rawEntries.length === 0) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "ZIP 压缩包中没有可用文件。");
  }

  // 若顶层统一包了一层目录（例如 my-plugin/superhive-plugin.json），自动剥离该顶层目录
  const hasRootManifest = rawEntries.some((entry) => entry.rawPath === PLUGIN_MANIFEST_FILE);
  let stripPrefix = "";
  if (!hasRootManifest) {
    const firstSegments = new Set(
      rawEntries.map((entry) => {
        const slash = entry.rawPath.indexOf("/");
        return slash > 0 ? entry.rawPath.slice(0, slash) : "";
      }),
    );
    if (firstSegments.size === 1) {
      const only = [...firstSegments][0]!;
      if (only && rawEntries.some((entry) => entry.rawPath === `${only}/${PLUGIN_MANIFEST_FILE}`)) {
        stripPrefix = `${only}/`;
      }
    }
  }

  const extracted: Array<{ path: string; data: Buffer }> = [];
  const seenLower = new Set<string>();
  let totalBytes = 0;

  for (const entry of rawEntries) {
    const relative = stripPrefix ? entry.rawPath.slice(stripPrefix.length) : entry.rawPath;
    if (isSkippableRepoMeta(relative)) continue;

    if (!isSafePluginRelativePath(relative)) {
      throw new PluginError(
        "PLUGIN_MARKET_INTEGRITY_FAILED",
        `ZIP 包含不允许的隐藏或非法路径：${relative}`,
      );
    }
    if (!isAllowedPluginFileExt(relative)) {
      throw new PluginError(
        "PLUGIN_MARKET_INTEGRITY_FAILED",
        `ZIP 包含不允许的文件类型：${relative}`,
      );
    }
    const lower = relative.toLowerCase();
    if (seenLower.has(lower)) {
      throw new PluginError(
        "PLUGIN_MARKET_INTEGRITY_FAILED",
        `ZIP 包含大小写冲突的文件名：${relative}`,
      );
    }
    seenLower.add(lower);

    if (extracted.length >= PLUGIN_MARKET_MAX_FILES) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件文件数量超出 64 个上限。");
    }

    const lfh = entry.localHeaderOffset;
    if (lfh + 30 > archive.length || archive.readUInt32LE(lfh) !== LFH_SIG) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `ZIP 本地文件头损坏：${relative}`);
    }
    const localNameLen = archive.readUInt16LE(lfh + 26);
    const localExtraLen = archive.readUInt16LE(lfh + 28);
    const dataStart = lfh + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > archive.length) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `ZIP 文件数据截断：${relative}`);
    }
    const compressed = archive.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (entry.method === 0) {
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: PLUGIN_MARKET_MAX_FILE_BYTES });
      } catch {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `解压文件失败或超出大小上限：${relative}`,
        );
      }
    }
    if (data.length !== entry.uncompressedSize || data.length > PLUGIN_MARKET_MAX_FILE_BYTES) {
      throw new PluginError(
        "PLUGIN_MARKET_INTEGRITY_FAILED",
        `文件 ${relative} 解压大小与声明不符或超限。`,
      );
    }
    if (crc32(data) !== entry.crc) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `文件 ${relative} CRC-32 校验失败。`);
    }
    totalBytes += data.length;
    if (totalBytes > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件解压后总大小超过 5 MiB 上限。");
    }
    extracted.push({ path: relative, data });
  }

  if (extracted.length === 0) {
    throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "ZIP 压缩包中没有可安装的插件文件。");
  }
  return extracted;
}
