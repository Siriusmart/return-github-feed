import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const desktopDir = path.resolve(import.meta.dirname, "..");

type Maker = { name: string; config?: unknown };

/** 和 scripts/stage.mjs 一样把配置和它依赖的脚本放到同一个目录再加载（目录放在 apps/desktop 下，依赖才解析得到） */
type ForgeConfig = {
  makers: Maker[];
  packagerConfig: {
    extendInfo?: Record<string, unknown>;
    osxSign?: unknown;
    osxNotarize?: unknown;
    tmpdir?: string;
  };
  hooks: {
    postPackage: (
      config: unknown,
      result: { platform: string; outputPaths: string[] },
    ) => Promise<void>;
  };
};

function loadForgeConfig(): ForgeConfig {
  const stage = mkdtempSync(path.join(desktopDir, ".forge-config-test-"));
  const previous = process.env.SUPERHIVE_DESKTOP_DIR;
  try {
    copyFileSync(path.join(desktopDir, "forge.config.cjs"), path.join(stage, "forge.config.cjs"));
    for (const helper of ["prune-natives.cjs", "mac-sign.cjs"])
      copyFileSync(path.join(desktopDir, "scripts", helper), path.join(stage, helper));
    process.env.SUPERHIVE_DESKTOP_DIR = desktopDir;
    return createRequire(import.meta.url)(path.join(stage, "forge.config.cjs")) as ForgeConfig;
  } finally {
    if (previous === undefined) delete process.env.SUPERHIVE_DESKTOP_DIR;
    else process.env.SUPERHIVE_DESKTOP_DIR = previous;
    rmSync(stage, { recursive: true, force: true });
  }
}

describe("forge config", () => {
  it("Mac 主程序声明 LSUIElement：--superhive-cli 子进程不在 Dock 上冒图标（issue #24）", () => {
    // 正常打开时主进程再 app.dock.show()；去掉这项，Server 每起一个 CLI 子进程 Dock 都会闪一下
    expect(loadForgeConfig().packagerConfig.extendInfo).toMatchObject({ LSUIElement: true });
    expect(readFileSync(path.join(desktopDir, "src/main.ts"), "utf8")).toMatch(
      /app\.dock\.show\(\)/,
    );
  });

  it("Mac 上声明本地网络用途和 _superhive._tcp：附近的 SuperHive 广播、浏览要用（不写的话浏览拿不到结果）", () => {
    const info = loadForgeConfig().packagerConfig.extendInfo ?? {};
    expect(info.NSBonjourServices).toEqual(["_superhive._tcp"]);
    expect(info.NSLocalNetworkUsageDescription).toMatch(/local network/i);
  });

  it("Mac 上声明控制「终端」的用途：正式签名开了 hardened runtime，「在终端里打开」要系统授权", () => {
    expect(loadForgeConfig().packagerConfig.extendInfo?.NSAppleEventsUsageDescription).toMatch(
      /Terminal/,
    );
  });

  it("Mac 上声明麦克风用途：输入框的语音输入要系统授权，签名里也要带 audio-input", () => {
    expect(loadForgeConfig().packagerConfig.extendInfo?.NSMicrophoneUsageDescription).toMatch(
      /voice input/,
    );
    expect(readFileSync(path.join(desktopDir, "scripts/mac-sign.cjs"), "utf8")).toContain(
      "com.apple.security.device.audio-input",
    );
  });

  it("没设签名证书时不开 osxSign / osxNotarize（照旧整体 ad-hoc 签名）", () => {
    if (process.env.SUPERHIVE_MAC_SIGN_IDENTITY) return;
    const { packagerConfig } = loadForgeConfig();
    expect(packagerConfig).not.toHaveProperty("osxSign");
    expect(packagerConfig).not.toHaveProperty("osxNotarize");
  });

  it("packager 用这个目录专用的临时目录：不和同一台电脑上别的 worktree 共用（packager 开始时会清空它）", () => {
    const dir = loadForgeConfig().packagerConfig.tmpdir ?? "";
    expect(path.isAbsolute(dir)).toBe(true);
    expect(path.basename(path.dirname(dir))).toBe("superhive-packager");
    expect(path.basename(dir)).toMatch(/^[0-9a-f]{12}$/);
  });

  it("asar 的 unpack 规则只写文件名（带 **/ 时路径里有以点开头的目录就匹配不上）", () => {
    const { packagerConfig } = loadForgeConfig() as {
      packagerConfig: { asar?: { unpack?: string } };
    };
    expect(packagerConfig.asar?.unpack).toMatch(/^\{[^/]+\}$/);
    expect(packagerConfig.asar?.unpack).toContain("spawn-helper");
  });

  it("Mac 打包后原生模块不在 app.asar.unpacked 里就报错，不往下签名", async () => {
    const out = mkdtempSync(path.join(tmpdir(), "forge-unpacked-"));
    try {
      mkdirSync(path.join(out, "SuperHive.app/Contents/Resources"), { recursive: true });
      await expect(
        loadForgeConfig().hooks.postPackage({}, { platform: "darwin", outputPaths: [out] }),
      ).rejects.toThrow(/app\.asar\.unpacked/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("names the Windows installer with the version and architecture", async () => {
    const { version } = JSON.parse(readFileSync(path.join(desktopDir, "package.json"), "utf8")) as {
      version: string;
    };
    const squirrel = loadForgeConfig().makers.find(
      (maker) => maker.name === "@electron-forge/maker-squirrel",
    );
    expect(typeof squirrel?.config).toBe("function");
    const config = await (squirrel!.config as (arch: string) => unknown)("x64");
    expect(config).toEqual({
      name: "SuperHive",
      setupExe: `SuperHive-${version}-win-x64-Setup.exe`,
    });
    expect(await (squirrel!.config as (arch: string) => unknown)("arm64")).toMatchObject({
      setupExe: `SuperHive-${version}-win-arm64-Setup.exe`,
    });
  });
});

describe("scripts/release-assets.mjs", () => {
  it("用上一正式版做升级测试，校验本地缓存，不能跳过缺包的版本", async () => {
    const { pathToFileURL } = await import("node:url");
    const script = pathToFileURL(path.join(desktopDir, "scripts/release-assets.mjs")).href;
    type Asset = { name: string; digest: string; size: number };
    const { previousAsset, matchesAsset } = (await import(script)) as {
      previousAsset: (releases: unknown[], platform: string, candidate: string) => Asset;
      matchesAsset: (file: string, asset: Asset) => Promise<boolean>;
    };
    const file = path.join(desktopDir, "package.json");
    const bytes = readFileSync(file);
    const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
    const name = "SuperHive-darwin-arm64-0.9.10.zip";
    const asset = { name, digest, size: bytes.length };
    const releases = [
      { tag_name: "v0.9.9" },
      { tag_name: "v0.9.12", draft: true },
      { tag_name: "v0.9.11", prerelease: true },
      { tag_name: "v0.9.13" },
      { tag_name: "v0.9.14" },
      { tag_name: "v0.9.10", assets: [asset, { ...asset, name: "SuperHive-0.9.10-full.nupkg" }] },
    ];
    expect(previousAsset(releases, "darwin", "0.9.13")).toEqual({ ...asset, version: "0.9.10" });
    expect(previousAsset(releases, "win32", "0.9.13").name).toBe("SuperHive-0.9.10-full.nupkg");
    expect(() =>
      previousAsset([...releases, { tag_name: "v0.9.12", assets: [] }], "darwin", "0.9.13"),
    ).toThrow(/缺少/);
    expect(() =>
      previousAsset(
        [{ tag_name: "v0.9.10", assets: [{ ...asset, digest: null }] }],
        "darwin",
        "0.9.13",
      ),
    ).toThrow(/SHA-256/);
    expect(await matchesAsset(file, asset)).toBe(true);
    expect(await matchesAsset(file, { ...asset, size: bytes.length - 1 })).toBe(false);
    expect(await matchesAsset(file, { ...asset, digest: "sha256:" + "0".repeat(64) })).toBe(false);
  });

  it("收集的文件名和客户端认的更新包一致", async () => {
    const { pathToFileURL } = await import("node:url");
    const { macZipName, nupkgName, assetPattern } = await import("./update-check.js");
    const script = pathToFileURL(path.join(desktopDir, "scripts/release-assets.mjs")).href;
    const { expectedAssets } = (await import(script)) as {
      expectedAssets: (platform: string, version: string) => [string, boolean][];
    };
    const names = (platform: string) =>
      expectedAssets(platform, "1.2.3").map(([file]) => path.basename(file));
    const mac = names("darwin");
    expect(mac).toContain(macZipName("1.2.3"));
    expect(mac.some((name) => assetPattern("darwin", "arm64")!.test(name))).toBe(true);
    const win = names("win32");
    expect(win).toEqual(expect.arrayContaining(["RELEASES", nupkgName("1.2.3")]));
    expect(win.some((name) => assetPattern("win32", "x64")!.test(name))).toBe(true);
    expect(expectedAssets("linux", "1.2.3")).toEqual([]);
  });
});
