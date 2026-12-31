import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_INTERVAL_MS,
  LATEST_RELEASE_API,
  compareVersions,
  isAllowedReleaseUrl,
  LATEST_RELEASE_PAGE,
  loadUpdateCache,
  parseAssetListing,
  parseDigest,
  parseLatestTag,
  parseRateLimit,
  parseRelease,
  probedSize,
  pickInstallPackage,
  pickAsset,
  saveUpdateCache,
  summarizeNotes,
  UPDATE_CACHE_VERSION,
  UpdateChecker,
  type UpdateCache,
  type UpdateFetch,
} from "./update-check.js";

const BASE = "https://github.com/wangrongding/SuperHive/releases";

function release(version: string, extra: Record<string, unknown> = {}) {
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    html_url: `${BASE}/tag/v${version}`,
    published_at: "2026-11-30T12:00:00Z",
    body: "## 本版改动 / What's changed\n\n- 新功能 A / Feature A\n- **修复** B / Fix `B`\n\n**Full Changelog**: x",
    assets: [
      {
        name: `SuperHive-${version}-arm64.dmg`,
        browser_download_url: `${BASE}/download/v${version}/SuperHive-${version}-arm64.dmg`,
        size: 100,
        state: "uploaded",
      },
      {
        name: `SuperHive-${version}-win-x64-Setup.exe`,
        browser_download_url: `${BASE}/download/v${version}/SuperHive-${version}-win-x64-Setup.exe`,
        size: 200,
        state: "uploaded",
      },
    ],
    ...extra,
  };
}

function response(status: number, body?: unknown, etag?: string) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => (name.toLowerCase() === "etag" ? (etag ?? null) : null) },
    json: async () => body,
  };
}

function setup(options: {
  current?: string;
  platform?: string;
  arch?: string;
  cache?: UpdateCache;
  replies?: Array<ReturnType<typeof response> | Error>;
}) {
  let now = 1_000_000;
  let cache: UpdateCache = options.cache ?? {};
  const saves: UpdateCache[] = [];
  const replies = [...(options.replies ?? [])];
  const fetch = vi.fn<UpdateFetch>(async () => {
    const next = replies.shift();
    if (!next) throw new Error("no reply");
    if (next instanceof Error) throw next;
    return next;
  });
  const checker = new UpdateChecker({
    currentVersion: options.current ?? "0.4.7",
    platform: options.platform ?? "darwin",
    arch: options.arch ?? "arm64",
    fetch,
    load: () => cache,
    save: (next) => {
      cache = next;
      saves.push(next);
    },
    now: () => now,
  });
  return {
    checker,
    fetch,
    saves,
    advance: (ms: number) => {
      now += ms;
    },
    cache: () => cache,
  };
}

describe("compareVersions", () => {
  it("按数字逐段比较，前缀 v 不影响", () => {
    expect(compareVersions("0.4.8", "0.4.7")).toBe(1);
    expect(compareVersions("v0.4.10", "0.4.9")).toBe(1);
    expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareVersions("1.0.0", "v1.0.0")).toBe(0);
    expect(compareVersions("0.4.7", "0.5.0")).toBe(-1);
  });

  it("预发布版比正式版旧，预发布标识按 semver 比", () => {
    expect(compareVersions("1.0.0-beta", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
  });

  it("不是版本号时当作一样（不提示）", () => {
    expect(compareVersions("latest", "0.4.7")).toBe(0);
    expect(compareVersions("0.4", "0.4.7")).toBe(0);
  });
});

describe("isAllowedReleaseUrl", () => {
  it("只放行 github.com 上本仓库 Release 下的 https 地址", () => {
    expect(isAllowedReleaseUrl(`${BASE}/tag/v0.4.8`)).toBe(true);
    expect(isAllowedReleaseUrl(`${BASE}/download/v0.4.8/SuperHive-0.4.8-arm64.dmg`)).toBe(true);
    expect(isAllowedReleaseUrl(`${BASE}/`)).toBe(true);
  });

  it.each([
    "http://github.com/wangrongding/SuperHive/releases/tag/v1.0.0",
    "https://github.com.evil.com/wangrongding/SuperHive/releases/tag/v1.0.0",
    "https://evil.com/wangrongding/SuperHive/releases/tag/v1.0.0",
    "https://github.com/someone/SuperHive/releases/tag/v1.0.0",
    "https://github.com/wangrongding/SuperHive/issues/1",
    "https://github.com/wangrongding/SuperHive/releases/../../../evil/repo",
    "https://github.com/wangrongding/SuperHive/releases%2F..%2F..%2Fevil",
    "https://github.com/wangrongding/SuperHive/releases/download/v1/a%2F..%2Fb",
    "https://user:pass@github.com/wangrongding/SuperHive/releases/tag/v1",
    "https://github.com:8443/wangrongding/SuperHive/releases/tag/v1",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "",
    42,
    undefined,
  ])("拒绝 %s", (url) => {
    expect(isAllowedReleaseUrl(url)).toBe(false);
  });
});

describe("pickAsset", () => {
  const assets = parseRelease(release("0.4.8"))!.assets;

  it("mac arm64 选 dmg，Windows x64 选 Setup.exe", () => {
    expect(pickAsset(assets, "darwin", "arm64")?.name).toBe("SuperHive-0.4.8-arm64.dmg");
    expect(pickAsset(assets, "win32", "x64")?.name).toBe("SuperHive-0.4.8-win-x64-Setup.exe");
  });

  it("没有对应安装包的平台不选", () => {
    expect(pickAsset(assets, "darwin", "x64")).toBeUndefined();
    expect(pickAsset(assets, "win32", "arm64")).toBeUndefined();
    expect(pickAsset(assets, "linux", "x64")).toBeUndefined();
  });

  it("Release 里缺本平台的包时不选", () => {
    const onlyMac = assets.filter((asset) => asset.name.endsWith(".dmg"));
    expect(pickAsset(onlyMac, "win32", "x64")).toBeUndefined();
  });

  it("地址不在本仓库的包不选", () => {
    expect(
      pickAsset(
        [{ name: "SuperHive-0.4.8-arm64.dmg", url: "https://evil.com/x.dmg", size: 1 }],
        "darwin",
        "arm64",
      ),
    ).toBeUndefined();
  });
});

describe("parseRelease", () => {
  it("取版本号、发布页、说明摘要和本仓库的安装包", () => {
    const parsed = parseRelease(release("0.4.8"))!;
    expect(parsed.version).toBe("0.4.8");
    expect(parsed.pageUrl).toBe(`${BASE}/tag/v0.4.8`);
    expect(parsed.notes).toEqual(["新功能 A / Feature A", "修复 B / Fix B"]);
    expect(parsed.assets).toHaveLength(2);
  });

  it("跳过 draft、prerelease 和带预发布标识的 tag", () => {
    expect(parseRelease(release("0.4.8", { draft: true }))).toBeUndefined();
    expect(parseRelease(release("0.4.8", { prerelease: true }))).toBeUndefined();
    expect(parseRelease(release("0.4.8-beta.1"))).toBeUndefined();
  });

  it("发布页不在本仓库、版本号不对的不要", () => {
    expect(parseRelease(release("0.4.8", { html_url: "https://evil.com/x" }))).toBeUndefined();
    expect(parseRelease(release("0.4.8", { tag_name: "nightly" }))).toBeUndefined();
    expect(parseRelease(null)).toBeUndefined();
  });

  it("丢掉地址不对、还没传完的安装包", () => {
    const parsed = parseRelease(
      release("0.4.8", {
        assets: [
          { name: "a.dmg", browser_download_url: "https://evil.com/a.dmg", size: 1 },
          {
            name: "SuperHive-0.4.8-arm64.dmg",
            browser_download_url: `${BASE}/download/v0.4.8/SuperHive-0.4.8-arm64.dmg`,
            size: 1,
            state: "starter",
          },
        ],
      }),
    )!;
    expect(parsed.assets).toEqual([]);
  });
});

describe("summarizeNotes", () => {
  it("没有「本版改动」一节时取正文里的列表项，去掉链接和 HTML，最多 8 条", () => {
    const body = Array.from({ length: 12 }, (_, i) => `* [第 ${i} 条](https://x) <b>粗</b>`).join(
      "\n",
    );
    const notes = summarizeNotes(body);
    expect(notes).toHaveLength(8);
    expect(notes[0]).toBe("第 0 条 粗");
  });

  it("太长的一条截断", () => {
    const [note] = summarizeNotes(`- ${"长".repeat(500)}`);
    expect(Array.from(note!).length).toBe(160);
    expect(note!.endsWith("…")).toBe(true);
  });

  it("不是字符串时为空", () => {
    expect(summarizeNotes(undefined)).toEqual([]);
  });
});

describe("UpdateChecker", () => {
  it("查到更新的正式版并且有本平台安装包时提示，不给网页任何链接", async () => {
    const { checker, fetch } = setup({ replies: [response(200, release("0.4.8"), '"e1"')] });
    const info = await checker.check();
    expect(fetch).toHaveBeenCalledWith(
      LATEST_RELEASE_API,
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "application/vnd.github+json" }),
      }),
    );
    expect(info).toEqual({
      version: "0.4.8",
      currentVersion: "0.4.7",
      publishedAt: "2026-11-30T12:00:00Z",
      notes: ["新功能 A / Feature A", "修复 B / Fix B"],
      assetName: "SuperHive-0.4.8-arm64.dmg",
      assetSize: 100,
    });
    expect(JSON.stringify(info)).not.toContain("https://");
  });

  it("和当前一样或更旧的版本不提示", async () => {
    const same = setup({ replies: [response(200, release("0.4.7"))] });
    expect(await same.checker.check()).toBeNull();
    const older = setup({ current: "0.5.0", replies: [response(200, release("0.4.8"))] });
    expect(await older.checker.check()).toBeNull();
  });

  it("本平台没有安装包时不提示", async () => {
    const { checker } = setup({
      platform: "linux",
      arch: "x64",
      replies: [response(200, release("0.4.8"))],
    });
    expect(await checker.check()).toBeNull();
  });

  it("6 小时内再查直接用缓存，不发请求；过了 6 小时带 ETag 再查，304 时沿用缓存", async () => {
    const env = setup({ replies: [response(200, release("0.4.8"), '"e1"'), response(304)] });
    await env.checker.check();
    env.advance(CHECK_INTERVAL_MS - 1);
    expect((await env.checker.check())?.version).toBe("0.4.8");
    expect(env.fetch).toHaveBeenCalledTimes(1);
    expect(env.checker.msUntilNextCheck()).toBe(1);

    env.advance(1);
    expect((await env.checker.check())?.version).toBe("0.4.8");
    expect(env.fetch).toHaveBeenCalledTimes(2);
    expect(env.fetch.mock.calls[1]![1].headers["If-None-Match"]).toBe('"e1"');
    expect(env.cache().checkedAt).toBe(1_000_000 + CHECK_INTERVAL_MS);
  });

  it("启动时读到新鲜的缓存就不请求", async () => {
    const cache: UpdateCache = {
      checkedAt: 1_000_000 - 1000,
      release: parseRelease(release("0.4.9"))!,
    };
    const { checker, fetch } = setup({ cache });
    expect((await checker.check())?.version).toBe("0.4.9");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("系统时间往回拨时当作过期", async () => {
    const { checker } = setup({ cache: { checkedAt: 2_000_000 } });
    expect(checker.isStale()).toBe(true);
  });

  it("断网、限流、返回不对都安静跳过，保留上次的结果，不更新检查时间", async () => {
    const cache: UpdateCache = {
      checkedAt: 1_000_000 - CHECK_INTERVAL_MS,
      release: parseRelease(release("0.4.8"))!,
    };
    const env = setup({
      cache,
      replies: [
        new Error("offline"),
        response(403, { message: "rate limited" }),
        response(200, "<html>"),
      ],
    });
    expect((await env.checker.check())?.version).toBe("0.4.8");
    expect(env.checker.lastCheckFailed).toBe(true);
    expect((await env.checker.check())?.version).toBe("0.4.8");
    expect(env.saves).toHaveLength(0);
    // 200 但内容不是 Release：查成功了，只是没有可提示的版本
    expect(await env.checker.check()).toBeNull();
    expect(env.checker.lastCheckFailed).toBe(false);
  });

  it("同时多次检查只发一个请求", async () => {
    const { checker, fetch } = setup({ replies: [response(200, release("0.4.8"))] });
    const [a, b] = await Promise.all([checker.check(), checker.check(true)]);
    expect(a?.version).toBe("0.4.8");
    expect(b?.version).toBe("0.4.8");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("忽略这个版本后不再提示，出了更新的版本照常提示", async () => {
    const env = setup({
      replies: [response(200, release("0.4.8")), response(200, release("0.4.9"))],
    });
    await env.checker.check();
    expect(env.checker.dismiss("0.4.9")).toBe(false);
    expect(env.checker.dismiss("0.4.8")).toBe(true);
    expect(env.checker.current()).toBeNull();
    expect(env.cache().dismissed).toEqual(["0.4.8"]);
    expect(await env.checker.check(true)).toMatchObject({ version: "0.4.9" });
  });

  it("手动检查马上联网，之前忽略过的版本重新提示；查不到时 lastCheckFailed", async () => {
    const env = setup({
      replies: [response(200, release("0.4.8")), response(304, {}), new Error("offline")],
    });
    await env.checker.check();
    env.checker.dismiss("0.4.8");
    expect(env.checker.current()).toBeNull();
    // 刚查过、还在 6 小时内也照样发请求
    expect(await env.checker.checkNow()).toMatchObject({ version: "0.4.8" });
    expect(env.fetch).toHaveBeenCalledTimes(2);
    expect(env.cache().dismissed).toEqual([]);
    expect(env.checker.lastCheckFailed).toBe(false);
    // 断网：照旧给上次查到的结果，并标出这次没查成
    expect(await env.checker.checkNow()).toMatchObject({ version: "0.4.8" });
    expect(env.checker.lastCheckFailed).toBe(true);
  });

  it("要打开的地址只从检查结果里取：下载给本平台安装包，发布页给 Release 页；别的一律不给", async () => {
    const env = setup({
      platform: "win32",
      arch: "x64",
      replies: [response(200, release("0.4.8"))],
    });
    expect(env.checker.urlFor("download")).toBeUndefined();
    await env.checker.check();
    expect(env.checker.urlFor("download")).toBe(
      `${BASE}/download/v0.4.8/SuperHive-0.4.8-win-x64-Setup.exe`,
    );
    expect(env.checker.urlFor("release")).toBe(`${BASE}/tag/v0.4.8`);
    expect(env.checker.urlFor("https://evil.com")).toBeUndefined();
    expect(env.checker.urlFor(undefined)).toBeUndefined();
    env.checker.dismiss("0.4.8");
    expect(env.checker.urlFor("download")).toBeUndefined();
  });
});

describe("loadUpdateCache / saveUpdateCache", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("存了能读回来", () => {
    dir = mkdtempSync(path.join(tmpdir(), "update-cache-"));
    const file = path.join(dir, "update-check.json");
    const cache: UpdateCache = {
      checkedAt: 123,
      etag: '"e"',
      release: parseRelease(release("0.4.8"))!,
      dismissed: ["0.4.6"],
    };
    saveUpdateCache(file, cache);
    expect(loadUpdateCache(file)).toEqual(cache);
  });

  it("文件被改过：不在本仓库的地址、不是版本号的条目都丢掉", () => {
    dir = mkdtempSync(path.join(tmpdir(), "update-cache-"));
    const file = path.join(dir, "update-check.json");
    const parsed = parseRelease(release("0.4.8"))!;
    writeFileSync(
      file,
      JSON.stringify({
        version: UPDATE_CACHE_VERSION,
        checkedAt: "soon",
        release: {
          ...parsed,
          assets: [
            ...parsed.assets,
            { name: "SuperHive-9-arm64.dmg", url: "https://evil.com/x", size: 1 },
          ],
        },
        dismissed: ["0.4.6", "bad", 3],
      }),
    );
    const cache = loadUpdateCache(file);
    expect(cache.checkedAt).toBeUndefined();
    expect(cache.release?.assets).toHaveLength(2);
    expect(cache.dismissed).toEqual(["0.4.6"]);

    writeFileSync(
      file,
      JSON.stringify({
        version: UPDATE_CACHE_VERSION,
        release: { ...parsed, pageUrl: "https://evil.com" },
      }),
    );
    expect(loadUpdateCache(file).release).toBeUndefined();
  });

  it("文件不存在或坏了时是空缓存", () => {
    dir = mkdtempSync(path.join(tmpdir(), "update-cache-"));
    const file = path.join(dir, "update-check.json");
    expect(loadUpdateCache(file)).toEqual({});
    writeFileSync(file, "{oops");
    expect(loadUpdateCache(file)).toEqual({});
    expect(readFileSync(file, "utf8")).toBe("{oops");
  });
});

describe("应用内更新包", () => {
  const SHA = "a".repeat(64);
  const asset = (name: string, extra: Record<string, unknown> = {}, tag = "v0.4.8") => ({
    name,
    browser_download_url: `${BASE}/download/${tag}/${name}`,
    size: 300,
    state: "uploaded",
    ...extra,
  });
  const withAssets = (assets: unknown[]) =>
    parseRelease(release("0.4.8", { assets: [...release("0.4.8").assets, ...assets] }))!;

  it.each([
    ["darwin", "arm64", "mac-zip"],
    ["win32", "x64", "squirrel"],
  ])("从 0.9.13 升至四位次版本号时能选中 %s 更新包", async (platform, arch, kind) => {
    const version = "0.1228.1";
    const body = release(version, {
      assets: [
        ...release(version).assets,
        ...["SuperHive-darwin-arm64-0.1228.1.zip", "RELEASES", "SuperHive-0.1228.1-full.nupkg"].map(
          (name) => asset(name, { digest: `sha256:${SHA}` }, `v${version}`),
        ),
      ],
    });
    const { checker } = setup({
      current: "0.9.13",
      platform,
      arch,
      replies: [response(200, body)],
    });
    expect(await checker.check()).toMatchObject({ version });
    expect(checker.installPackage()).toMatchObject({ version, kind, sha256: SHA });
  });

  it.each([
    ["darwin", "arm64", "mac-zip"],
    ["win32", "x64", "squirrel"],
  ])("从 0.1228.1 升至 2027.101.1 时能选中 %s 更新包", async (platform, arch, kind) => {
    const version = "2027.101.1";
    const body = release(version, {
      assets: [
        ...release(version).assets,
        ...[
          "SuperHive-darwin-arm64-2027.101.1.zip",
          "RELEASES",
          "SuperHive-2027.101.1-full.nupkg",
        ].map((name) => asset(name, { digest: `sha256:${SHA}` }, `v${version}`)),
      ],
    });
    const { checker } = setup({
      current: "0.1228.1",
      platform,
      arch,
      replies: [response(200, body)],
    });
    expect(await checker.check()).toMatchObject({ version });
    expect(checker.installPackage()).toMatchObject({ version, kind, sha256: SHA });
  });

  it("parseDigest 只认 sha256:<64 位十六进制>", () => {
    expect(parseDigest(`sha256:${"A".repeat(64)}`)).toBe("a".repeat(64));
    expect(parseDigest(`sha1:${"a".repeat(40)}`)).toBeUndefined();
    expect(parseDigest(`sha256:${"a".repeat(63)}`)).toBeUndefined();
    expect(parseDigest(undefined)).toBeUndefined();
  });

  it("Mac 要 darwin-arm64 的 zip，并且必须带 sha256", () => {
    const zip = "SuperHive-darwin-arm64-0.4.8.zip";
    const parsed = withAssets([asset(zip, { digest: `sha256:${SHA}` })]);
    expect(pickInstallPackage(parsed, "darwin", "arm64")).toEqual({
      kind: "mac-zip",
      version: "0.4.8",
      url: `${BASE}/download/v0.4.8/${zip}`,
      size: 300,
      sha256: SHA,
    });
    expect(pickInstallPackage(withAssets([asset(zip)]), "darwin", "arm64")).toBeUndefined();
    // 版本号对不上的 zip 不要
    expect(
      pickInstallPackage(
        withAssets([asset("SuperHive-darwin-arm64-0.4.7.zip", { digest: `sha256:${SHA}` })]),
        "darwin",
        "arm64",
      ),
    ).toBeUndefined();
    expect(pickInstallPackage(parsed, "darwin", "x64")).toBeUndefined();
    expect(pickInstallPackage(parsed, "linux", "x64")).toBeUndefined();
  });

  it("Windows 要同一个 Release 下的 RELEASES 和 full.nupkg，feed 是那个下载目录", () => {
    const parsed = withAssets([asset("RELEASES"), asset("SuperHive-0.4.8-full.nupkg")]);
    expect(pickInstallPackage(parsed, "win32", "x64")).toEqual({
      kind: "squirrel",
      version: "0.4.8",
      feedUrl: `${BASE}/download/v0.4.8`,
      releasesUrl: `${BASE}/download/v0.4.8/RELEASES`,
      nupkgUrl: `${BASE}/download/v0.4.8/SuperHive-0.4.8-full.nupkg`,
      nupkgName: "SuperHive-0.4.8-full.nupkg",
      size: 300,
    });
    // GitHub 给了 nupkg 的 sha256 时一起带上，下载时也核对
    expect(
      pickInstallPackage(
        withAssets([
          asset("RELEASES"),
          asset("SuperHive-0.4.8-full.nupkg", { digest: `sha256:${SHA}` }),
        ]),
        "win32",
        "x64",
      ),
    ).toMatchObject({ kind: "squirrel", sha256: SHA });
    expect(pickInstallPackage(withAssets([asset("RELEASES")]), "win32", "x64")).toBeUndefined();
    expect(
      pickInstallPackage(
        withAssets([asset("RELEASES"), asset("SuperHive-0.4.8-full.nupkg", {}, "v0.4.7")]),
        "win32",
        "x64",
      ),
    ).toBeUndefined();
    expect(pickInstallPackage(parsed, "win32", "arm64")).toBeUndefined();
  });

  it("检查器只在有要提示的新版时给更新包", async () => {
    const zip = asset("SuperHive-darwin-arm64-0.4.8.zip", { digest: `sha256:${SHA}` });
    const body = release("0.4.8", { assets: [...release("0.4.8").assets, zip] });
    const make = (current: string) =>
      new UpdateChecker({
        currentVersion: current,
        platform: "darwin",
        arch: "arm64",
        fetch: async () => response(200, body),
        load: () => ({}),
        save: () => undefined,
      });
    const newer = make("0.4.7");
    await newer.check();
    expect(newer.installPackage()).toMatchObject({ kind: "mac-zip", sha256: SHA });
    const same = make("0.4.8");
    await same.check();
    expect(same.installPackage()).toBeUndefined();
  });

  it("老格式的缓存（没有 sha256 那一版）丢掉 release 和 ETag，重新查", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "update-cache-"));
    try {
      const file = path.join(dir, "update-check.json");
      const parsed = parseRelease(release("0.4.8"))!;
      writeFileSync(
        file,
        JSON.stringify({ checkedAt: 5, etag: '"e"', release: parsed, dismissed: ["0.4.6"] }),
      );
      expect(loadUpdateCache(file)).toEqual({ dismissed: ["0.4.6"] });
      saveUpdateCache(file, { checkedAt: 5, release: withAssets([]) });
      expect(JSON.parse(readFileSync(file, "utf8")).version).toBe(UPDATE_CACHE_VERSION);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("被 GitHub 限流", () => {
  const NOW = Date.parse("2026-12-04T09:00:00Z");
  const headers = (values: Record<string, string>) => ({
    get: (name: string) => values[name.toLowerCase()] ?? null,
  });

  it("parseRateLimit：403 只在限额用完或带 retry-after 时算限流，429 一律算", () => {
    // 匿名限额用完：按 GitHub 的 date 换算，本机时间快了 5 分钟也说得对（还要 6 分钟）
    expect(
      parseRateLimit(
        403,
        headers({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Date.parse("2026-12-04T09:01:00Z") / 1000),
          date: "Fri, 04 Dec 2026 08:55:00 GMT",
        }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW + 6 * 60_000 });
    // 没有 date 时直接用 reset
    expect(
      parseRateLimit(
        403,
        headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 90) }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW + 90_000 });
    // 短时间请求太多：retry-after 秒数优先
    expect(
      parseRateLimit(
        403,
        headers({ "retry-after": "60", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW + 60_000 });
    expect(parseRateLimit(429, headers({ "retry-after": "30" }), NOW)).toEqual({
      retryAt: NOW + 30_000,
    });
    expect(
      parseRateLimit(
        429,
        headers({
          "retry-after": "Fri, 04 Dec 2026 09:10:00 GMT",
          date: "Fri, 04 Dec 2026 09:00:00 GMT",
        }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW + 10 * 60_000 });
    // 是限流但不知道几点；reset 已经过了就是现在
    expect(parseRateLimit(429, headers({}), NOW)).toEqual({});
    expect(parseRateLimit(403, headers({ "x-ratelimit-remaining": "0" }), NOW)).toEqual({});
    expect(parseRateLimit(429, headers({ "retry-after": String(3 * 24 * 3600) }), NOW)).toEqual({});
    expect(
      parseRateLimit(
        403,
        headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 - 5) }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW });
    // 别的 403（没权限）、别的状态码不算
    expect(parseRateLimit(403, headers({ "x-ratelimit-remaining": "41" }), NOW)).toBeUndefined();
    expect(parseRateLimit(403, headers({}), NOW)).toBeUndefined();
    expect(parseRateLimit(500, headers({ "retry-after": "5" }), NOW)).toBeUndefined();
  });

  it("parseLatestTag 只认干净的正式版 tag", () => {
    expect(parseLatestTag({ id: 1, tag_name: "v0.7.0", update_url: "/x" })).toBe("v0.7.0");
    expect(parseLatestTag({ tag_name: "0.7.0" })).toBe("0.7.0");
    for (const tag of ["v0.7.0-beta.1", "v0.7.0+build", "v0.7.0/../x", "latest", 7])
      expect(parseLatestTag({ tag_name: tag })).toBeUndefined();
    expect(parseLatestTag("<html>")).toBeUndefined();
  });

  it("parseAssetListing 按复制按钮写明的文件名对上 sha256；别的 Release、对不上的不要", () => {
    const html = [
      listingItem("v0.7.0", "SuperHive-darwin-arm64-0.7.0.zip", SHA_A),
      listingItem("v0.7.0", "SuperHive-0.7.0-arm64.dmg"),
      // 同一个文件给了两个不同的值：不能用
      listingItem("v0.7.0", "RELEASES", SHA_A),
      `<clipboard-copy aria-label="Copy to clipboard digest for RELEASES" value="sha256:${SHA_B}"></clipboard-copy>`,
      // 别的 Release、跑出下载目录的、源码包
      listingItem("v0.6.1", "SuperHive-0.6.1-arm64.dmg", SHA_B),
      `<a href="/wangrongding/SuperHive/releases/download/v0.7.0/../../x" rel="nofollow">x</a>`,
      `<a href="/wangrongding/SuperHive/archive/refs/tags/v0.7.0.zip" rel="nofollow">Source code</a>`,
    ].join("\n");
    expect([...parseAssetListing(html, "v0.7.0")]).toEqual([
      ["SuperHive-darwin-arm64-0.7.0.zip", SHA_A],
      ["SuperHive-0.7.0-arm64.dmg", undefined],
      ["RELEASES", undefined],
    ]);
  });

  it("probedSize：206 看 Content-Range，200 看 Content-Length，别的不算", () => {
    expect(probedSize(206, headers({ "content-range": "bytes 0-0/183971951" }))).toBe(183971951);
    expect(probedSize(200, headers({ "content-length": "80" }))).toBe(80);
    expect(probedSize(206, headers({ "content-range": "bytes 0-0/*" }))).toBeUndefined();
    expect(probedSize(206, headers({ "content-length": "1" }))).toBeUndefined();
    expect(probedSize(200, headers({ "content-length": "0" }))).toBeUndefined();
    expect(probedSize(302, headers({ "content-length": "5" }))).toBeUndefined();
  });

  it("Mac：限流时改从网页查到新版，sha256 和大小齐全，照样能在应用里更新", async () => {
    const env = routed({
      replies: {
        ...websiteReplies("0.4.8", [
          ["SuperHive-0.4.8-arm64.dmg", SHA_A, 178395263],
          ["SuperHive-darwin-arm64-0.4.8.zip", SHA_B, 183971951],
          ["SuperHive-0.4.8-win-x64-Setup.exe", SHA_A, 213370880],
        ]),
      },
    });
    const info = await env.checker.checkNow();
    expect(info).toEqual({
      version: "0.4.8",
      currentVersion: "0.4.7",
      notes: [],
      assetName: "SuperHive-0.4.8-arm64.dmg",
      assetSize: 178395263,
    });
    expect(env.checker.lastCheckFailed).toBe(false);
    expect(env.checker.installPackage()).toEqual({
      kind: "mac-zip",
      version: "0.4.8",
      url: `${BASE}/download/v0.4.8/SuperHive-darwin-arm64-0.4.8.zip`,
      size: 183971951,
      sha256: SHA_B,
    });
    expect(env.checker.urlFor("release")).toBe(`${BASE}/tag/v0.4.8`);
    // 只量本平台要用的两个文件，Windows 的不碰；网页那几个都不带 API 的头
    expect(env.urls()).toEqual([
      LATEST_RELEASE_API,
      LATEST_RELEASE_PAGE,
      `${BASE}/expanded_assets/v0.4.8`,
      `${BASE}/download/v0.4.8/SuperHive-0.4.8-arm64.dmg`,
      `${BASE}/download/v0.4.8/SuperHive-darwin-arm64-0.4.8.zip`,
    ]);
    expect(env.headersFor(LATEST_RELEASE_PAGE)).toMatchObject({ Accept: "application/json" });
    expect(
      env.headersFor(`${BASE}/download/v0.4.8/SuperHive-darwin-arm64-0.4.8.zip`),
    ).toMatchObject({ Range: "bytes=0-0" });
    // 存下来（没有 ETag，下次 API 能用时整份重拿），存的东西重新读回来也能用
    const saved = env.cache();
    expect(saved.etag).toBeUndefined();
    expect(saved.checkedAt).toBe(NOW);
    expect(saved.release?.assets.map((asset) => asset.sha256)).toEqual([SHA_A, SHA_B]);
    expect(env.logs.join("\n")).toMatch(
      /api\.github\.com rate limited \(HTTP 403, retry after 2026-12-04T09:06:00\.000Z\); found v0\.4\.8 on github\.com/,
    );
    // 量大小的那个字节、没读的响应体都丢掉了
    expect(env.cancelled()).toBeGreaterThanOrEqual(3);
  });

  it("Windows：RELEASES、nupkg 都从网页拿到 sha256 和大小", async () => {
    const env = routed({
      platform: "win32",
      arch: "x64",
      replies: websiteReplies("0.4.8", [
        ["RELEASES", SHA_A, 80],
        ["SuperHive-0.4.8-full.nupkg", SHA_B, 213501204],
        ["SuperHive-0.4.8-win-x64-Setup.exe", SHA_A, 213370880],
        ["SuperHive-darwin-arm64-0.4.8.zip", SHA_B, 1],
      ]),
    });
    expect(await env.checker.checkNow()).toMatchObject({
      assetName: "SuperHive-0.4.8-win-x64-Setup.exe",
      assetSize: 213370880,
    });
    expect(env.checker.installPackage()).toEqual({
      kind: "squirrel",
      version: "0.4.8",
      feedUrl: `${BASE}/download/v0.4.8`,
      releasesUrl: `${BASE}/download/v0.4.8/RELEASES`,
      nupkgUrl: `${BASE}/download/v0.4.8/SuperHive-0.4.8-full.nupkg`,
      nupkgName: "SuperHive-0.4.8-full.nupkg",
      size: 213501204,
      sha256: SHA_B,
    });
    expect(env.urls()).not.toContain(`${BASE}/download/v0.4.8/SuperHive-darwin-arm64-0.4.8.zip`);
  });

  it("网页上最新的不比当前新：已是最新，只多问一次网页", async () => {
    const env = routed({ current: "0.4.8", replies: websiteReplies("0.4.8", []) });
    expect(await env.checker.checkNow()).toBeNull();
    expect(env.checker.lastCheckFailed).toBe(false);
    expect(env.urls()).toEqual([LATEST_RELEASE_API, LATEST_RELEASE_PAGE]);
    expect(env.cache().release?.version).toBe("0.4.8");
  });

  it("网页也查不全时按限流报，几点能再查；不降校验、不拿不全的结果说已是最新", async () => {
    const cases: Array<[string, Record<string, Reply>]> = [
      [
        "zip 没有 sha256",
        websiteReplies("0.4.8", [
          ["SuperHive-0.4.8-arm64.dmg", SHA_A, 100],
          ["SuperHive-darwin-arm64-0.4.8.zip", undefined, 100],
        ]),
      ],
      [
        "网页认不出安装包",
        {
          ...websiteReplies("0.4.8", []),
          [`${BASE}/expanded_assets/v0.4.8`]: { text: "<div>改版了</div>" },
        },
      ],
      [
        "大小拿不到",
        {
          ...websiteReplies("0.4.8", [["SuperHive-0.4.8-arm64.dmg", SHA_A, 100]]),
          [`${BASE}/download/v0.4.8/SuperHive-0.4.8-arm64.dmg`]: { status: 403 },
        },
      ],
      ["跳到的不是 JSON", { [LATEST_RELEASE_PAGE]: { text: "<!DOCTYPE html>" } }],
      ["网页也 429", { [LATEST_RELEASE_PAGE]: { status: 429 } }],
      ["网页连不上", { [LATEST_RELEASE_PAGE]: new Error("net::ERR_CONNECTION_RESET") }],
    ];
    for (const [label, replies] of cases) {
      const previous = parseRelease(release("0.4.6"))!;
      const env = routed({ replies, cache: { checkedAt: 5, release: previous } });
      expect(await env.checker.checkNow(), label).toBeNull();
      expect(env.checker.lastFailure, label).toEqual({
        reason: "rate-limited",
        retryAt: NOW + 6 * 60_000,
      });
      expect(env.saves, label).toHaveLength(0);
      expect(env.logs.join("\n"), label).toMatch(/rate limited .*github\.com fallback failed/);
    }
  });

  it("不是限流的 403、断网照旧算没查成，不去网页", async () => {
    const forbidden = routed({
      replies: {
        [LATEST_RELEASE_API]: { status: 403, headers: { "x-ratelimit-remaining": "59" } },
      },
    });
    await forbidden.checker.checkNow();
    expect(forbidden.checker.lastFailure).toEqual({ reason: "error" });
    expect(forbidden.urls()).toEqual([LATEST_RELEASE_API]);
    // 没读的响应体也丢掉
    expect(forbidden.cancelled()).toBe(1);
    const offline = routed({ replies: { [LATEST_RELEASE_API]: new Error("offline") } });
    await offline.checker.checkNow();
    expect(offline.checker.lastFailure).toEqual({ reason: "error" });
    expect(offline.checker.lastCheckFailed).toBe(true);
  });

  // ---------- 测试替身 ----------

  type Reply =
    Error | { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

  const SHA_A = "a".repeat(64);
  const SHA_B = "b".repeat(64);

  /** 网页 expanded_assets 里的一项，照 GitHub 现在的写法（去掉了图标） */
  function listingItem(tag: string, name: string, sha256?: string): string {
    const digest = sha256
      ? `<span data-view-component="true" class="Truncate-text">sha256:${sha256}</span>
</span>            <span data-view-component="true">
  <clipboard-copy id="clipboard-button-sha256:${sha256}" aria-label="Copy to clipboard digest for ${name}" type="button" value="sha256:${sha256}" data-view-component="true" class="Button--invisible Button--small Button Button--invisible-noVisuals color-fg-muted flex-shrink-0">
</clipboard-copy>`
      : "";
    return `<li data-view-component="true" class="Box-row d-flex flex-column flex-md-row">      <div data-view-component="true" class="d-flex flex-justify-start flex-items-center col-12 col-md-6">
        <span class="d-flex flex-items-start">
          <a href="/wangrongding/SuperHive/releases/download/${tag}/${name}" rel="nofollow" data-turbo="false" class="wb-break-all">
            <span class="text-bold">${name}</span>
          </a>
        </span>
</div>      <div data-view-component="true" class="d-flex flex-auto">${digest}
          <span style="white-space: nowrap;" data-view-component="true" class="color-fg-muted text-right">175 MB</span>
</div></li>`;
  }

  /** 网页那条路的几个回复：tag 页的 JSON、安装包列表、每个文件的 Range 探测 */
  function websiteReplies(
    version: string,
    files: Array<[name: string, sha256: string | undefined, size: number]>,
  ): Record<string, Reply> {
    const tag = `v${version}`;
    const replies: Record<string, Reply> = {
      [LATEST_RELEASE_PAGE]: {
        json: { id: 1, tag_name: tag, update_url: `/wangrongding/SuperHive/releases/tag/${tag}` },
      },
      [`${BASE}/expanded_assets/${tag}`]: {
        text: files.map(([name, sha256]) => listingItem(tag, name, sha256)).join("\n"),
      },
    };
    for (const [name, , size] of files)
      replies[`${BASE}/download/${tag}/${name}`] = {
        status: 206,
        headers: { "content-range": `bytes 0-0/${size}`, "content-length": "1" },
        text: "x",
      };
    return replies;
  }

  /** 按地址回复的检查器；API 默认回匿名限额用完（09:06 重置） */
  function routed(options: {
    current?: string;
    platform?: string;
    arch?: string;
    cache?: UpdateCache;
    replies: Record<string, Reply>;
  }) {
    const replies: Record<string, Reply> = {
      [LATEST_RELEASE_API]: {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Date.parse("2026-12-04T09:06:00Z") / 1000),
          date: "Fri, 04 Dec 2026 09:00:00 GMT",
        },
        json: { message: "API rate limit exceeded" },
      },
      ...options.replies,
    };
    let cache: UpdateCache = options.cache ?? {};
    const saves: UpdateCache[] = [];
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const logs: string[] = [];
    let cancelled = 0;
    const fetch = vi.fn<UpdateFetch>(async (url, init) => {
      calls.push({ url, headers: init.headers });
      const reply = replies[url];
      if (!reply) throw new Error(`unexpected ${url}`);
      if (reply instanceof Error) throw reply;
      const status = reply.status ?? 200;
      const values = Object.fromEntries(
        Object.entries(reply.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
      );
      const text = reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json));
      // 内容给完了也不关：没读完就丢掉时能数到
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return controller.close();
          sent = true;
          controller.enqueue(new TextEncoder().encode(text));
        },
        cancel() {
          cancelled += 1;
        },
      });
      return {
        status,
        ok: status >= 200 && status < 300,
        headers: { get: (name: string) => values[name.toLowerCase()] ?? null },
        body,
        json: async () => {
          const reader = body.getReader();
          let raw = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            raw += new TextDecoder().decode(value);
          }
          return JSON.parse(raw) as unknown;
        },
      };
    });
    const checker = new UpdateChecker({
      currentVersion: options.current ?? "0.4.7",
      platform: options.platform ?? "darwin",
      arch: options.arch ?? "arm64",
      fetch,
      load: () => cache,
      save: (next) => {
        cache = next;
        saves.push(next);
      },
      now: () => NOW,
      log: (line) => logs.push(line),
    });
    return {
      checker,
      saves,
      logs,
      cache: () => cache,
      urls: () => calls.map((call) => call.url),
      headersFor: (url: string) => calls.find((call) => call.url === url)?.headers,
      cancelled: () => cancelled,
    };
  }
});
