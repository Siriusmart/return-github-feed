/**
 * Electron Forge 配置。scripts/stage.mjs 把它复制进 .stage/app，Forge 在那里打包
 * （`electron-forge package .stage/app`），所以这里的路径都相对 .stage/app。
 *
 * Mac 的正式签名和公证按环境变量开（scripts/mac-sign.cjs）；Windows 签名、发布到 GitHub Release 还没开，
 * 位置留在下面的 TODO 里，见 apps/desktop/README.md「发布前要准备的」。
 */
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { FusesPlugin } = require("@electron-forge/plugin-fuses");
const { FuseV1Options, FuseVersion } = require("@electron/fuses");
const { prune: pruneNatives } = require("./prune-natives.cjs");
const macSign = require("./mac-sign.cjs");

// scripts/forge.mjs 传进来；Forge 加载配置时 __dirname 不一定是 .stage/app
const desktopDir = process.env.SUPERHIVE_DESKTOP_DIR ?? path.resolve(__dirname, "../..");
const { version } = require(path.join(desktopDir, "package.json"));

/**
 * 自带的 Node 运行时（scripts/stage.mjs 下载并校验好的 .stage/node），打包后在 resources/node。
 * 缺了就不打包：没有它的桌面端会让没装 Node 的用户跑不起 npm 装的 CLI。
 * 只有显式设了 SUPERHIVE_SKIP_BUNDLED_NODE=1（离线开发）才放行。
 */
const bundledNodeDir = path.join(desktopDir, ".stage", "node");
const hasBundledNode = fs.existsSync(path.join(bundledNodeDir, ".superhive-node"));
function assertBundledNode() {
  if (hasBundledNode || process.env.SUPERHIVE_SKIP_BUNDLED_NODE === "1") return;
  throw new Error(`Bundled Node runtime missing: ${bundledNodeDir}. Run scripts/stage.mjs first.`);
}

/** 这个目录专用的 packager 临时目录：在系统临时目录下按 desktopDir 区分 */
function packagerTmpdir() {
  const id = createHash("sha256").update(desktopDir).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), "superhive-packager", id);
}

/** Windows 安装包文件名带版本和架构，和 Release 上的文件名一致，不用再手动改名 */
function setupExeName(arch) {
  return `SuperHive-${version}-win-${arch}-Setup.exe`;
}

/** Mac 正式签名和公证：设了 SUPERHIVE_MAC_SIGN_IDENTITY 等环境变量才有，见 scripts/mac-sign.cjs */
const macSigning = macSign.macSigningFromEnv();

/**
 * Mac 没有证书时：打包后把整个 .app 重新 ad-hoc 签一遍。fuses 插件只重签了主程序，Info.plist 和资源的封印对不上
 * （codesign --verify 报 invalid Info.plist）；这样的包从网页下载后经用户「仍要打开」能用，但应用内更新换上去的
 * 新版本不带 quarantine，系统会直接拒绝打开（LaunchServices -54）。
 * 有证书时 osxSign 在打包过程中就把整个 .app 签好、公证好了，这里只核对。
 */
function signOrVerify(outputPaths) {
  for (const dir of outputPaths) {
    const app = path.join(dir, "SuperHive.app");
    // 先查原生模块解出来没有，没有就别签了
    macSign.unpackedNatives(app);
    if (!macSigning)
      execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
    macSign.verifyApp(app, macSigning);
  }
}

module.exports = {
  outDir: path.join(desktopDir, "out"),
  packagerConfig: {
    name: "SuperHive",
    executableName: process.platform === "linux" ? "superhive" : "SuperHive",
    appBundleId: "dev.superhive.desktop",
    appCategoryType: "public.app-category.developer-tools",
    // Mac 的 Info.plist 里声明 superhive:// 链接（打开别人的邀请、带 Agent 加入）；Windows 由主进程启动时注册
    protocols: [{ name: "SuperHive", schemes: ["superhive"] }],
    // Mac：主程序默认不进 Dock（LSUIElement），正常打开时主进程再 app.dock.show()（src/main.ts）。
    // Server 拉本机 Agent、查模型和 MCP 都是用这个主程序加 --superhive-cli 起的子进程；不这样的话
    // 每起一个子进程 Dock 都会先冒出一个图标、等 JS 跑起来调 dock.hide() 才消失（issue #24）。
    // 启动参数和环境变量都改不了这一点：进程是否进 Dock 在 JS 运行之前就按 Info.plist 定了
    // 附近的 SuperHive（docs/research/lan-nearby.md）：Server 用 mDNS 广播、浏览 _superhive._tcp。
    // macOS 14 起访问本地网络要用户同意，提示框里的说明取 NSLocalNetworkUsageDescription；
    // NSBonjourServices 写明要找的服务类型，不写的话浏览拿不到结果
    extendInfo: {
      LSUIElement: true,
      NSLocalNetworkUsageDescription:
        "SuperHive lets other SuperHive apps on your local network see this computer, and finds them, so you can invite people nearby or ask to join their rooms directly.",
      NSBonjourServices: ["_superhive._tcp"],
      // 「在终端里打开」（官方订阅登录、MCP 登录、看本机 Agent 的会话）用 osascript 让「终端」执行命令。
      // 正式签名开了 hardened runtime 以后，系统问「要控制终端」时用这句说明；主程序还要有 apple-events 权限（mac-sign.cjs）
      NSAppleEventsUsageDescription:
        "SuperHive opens Terminal to run commands you start from the app, such as signing in to an Agent or opening a local Agent's session.",
      // 输入框的语音输入：系统第一次问要不要给麦克风时用这句说明（签名里的 audio-input 见 mac-sign.cjs）
      NSMicrophoneUsageDescription:
        "SuperHive uses the microphone for voice input in the message box. Speech is recognized on this computer, and the audio never leaves it.",
    },
    icon: path.join(desktopDir, "build/icon"),
    // 复制到 Resources/node（Mac）、resources/node（Windows），在 asar 外面、可以直接执行
    extraResource: hasBundledNode ? [bundledNodeDir] : [],
    // 原生模块和 node-pty 的 spawn-helper 必须放在 asar 外面才能加载 / 执行。
    // 只写文件名、不带 **/：asar 用 minimatch(完整路径, 规则, { matchBase: true }) 判断，没有斜杠时只比文件名；
    // 带 **/ 时路径里一有以点开头的目录就一个都匹配不上（Mac 打包后 mac-sign.cjs 的 verifyApp 会查）
    asar: {
      unpack: "{*.node,spawn-helper,winpty-agent.exe,winpty.dll,conpty.dll,OpenConsole.exe}",
    },
    // 运行时依赖在 stage 里已经是 npm 装好的生产依赖，不用再裁剪
    prune: false,
    // 每个目录各用各的临时目录：packager 开始时会把整个临时目录清空，默认是所有人共用的
    // $TMPDIR/electron-packager，同一台电脑上另一个 worktree 一开始打包，正在公证的这一份就被删了。
    // 也不放进 .stage：上面 unpack 规则以前带 **/，遇到以点开头的目录就匹配不上，原生模块全被打进了 asar
    tmpdir: packagerTmpdir(),
    ignore: [
      /^\/forge\.config\.cjs$/,
      /^\/prune-natives\.cjs$/,
      /^\/mac-sign\.cjs$/,
      /^\/out($|\/)/,
      /\.map$/,
    ],
    // 原生模块只留目标平台的预编译，去掉调试符号和 C++ 源码
    afterCopy: [pruneNatives],
    // Mac：有证书时用 Developer ID 签名（hardened runtime）、交给苹果公证并钉上票据；没有时两个都不设
    ...macSign.packagerSigning(macSigning),
    // TODO(签名)：Windows 用 windowsSign（证书或 Azure Trusted Signing）
  },
  rebuildConfig: {
    // better-sqlite3 13 和 node-pty 都是 N-API 预编译包；只有 Linux 上的 node-pty 要按 Electron 编
    onlyModules: process.platform === "linux" ? ["node-pty"] : [],
  },
  makers: [
    { name: "@electron-forge/maker-dmg", platforms: ["darwin"], config: { format: "ULFO" } },
    { name: "@electron-forge/maker-zip", platforms: ["darwin", "linux", "win32"] },
    {
      name: "@electron-forge/maker-squirrel",
      platforms: ["win32"],
      // config 写成函数：Forge 按目标架构调用（maker-base 的 prepareConfig）
      config: (arch) => ({ name: "SuperHive", setupExe: setupExeName(arch) }),
    },
    {
      name: "@electron-forge/maker-deb",
      platforms: ["linux"],
      config: {
        options: { name: "superhive", productName: "SuperHive", categories: ["Development"] },
      },
    },
    {
      name: "@electron-forge/maker-rpm",
      platforms: ["linux"],
      config: {
        options: { name: "superhive", productName: "SuperHive", categories: ["Development"] },
      },
    },
  ],
  // TODO(发布)：publishers: [{ name: "@electron-forge/publisher-github", config: { repository: { owner, name }, draft: true } }]
  // 应用内更新：Windows 用 autoUpdater（Squirrel，读 Release 里的 RELEASES 和 -full.nupkg），
  // Mac 下载 Release 里 maker-zip 打的 SuperHive-darwin-arm64-<版本>.zip 自己替换 .app（src/mac-update.ts）。
  // 发版要上传的文件用 `pnpm --filter @superhive/desktop release-assets` 收集，见 docs/research/desktop-auto-update.md
  hooks: {
    prePackage: async () => {
      assertBundledNode();
      macSign.prepareKeychain(macSigning);
    },
    postPackage: async (_config, { platform, outputPaths }) => {
      if (platform === "darwin") signOrVerify(outputPaths);
    },
    postMake: async (_config, makeResults) => {
      if (macSigning) {
        for (const result of makeResults) {
          if (result.platform !== "darwin") continue;
          for (const file of result.artifacts)
            if (file.endsWith(".dmg")) macSign.signDmg(file, macSigning);
        }
      }
      return makeResults;
    },
  },
  plugins: [
    new FusesPlugin({
      version: FuseVersion.V1,
      // Electron 不能被当成任意 Node 用；本机 Agent 走 --superhive-cli，只跑包里的 CLI
      [FuseV1Options.RunAsNode]: false,
      // Windows 用 DPAPI 真加密；Mac 上主进程加了 use-mock-keychain，密钥固定、不碰钥匙串（src/keychain.ts）
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
      [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    }),
  ],
};
