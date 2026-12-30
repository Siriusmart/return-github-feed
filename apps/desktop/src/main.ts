/**
 * SuperHive 桌面端主进程。
 *
 * 两种运行方式：
 * - 正常打开：起（或连上）本机 Hive，窗口里加载现有的网页界面，并提供内置终端；
 * - `--superhive-cli ...`：Server 拉起本机 Agent 时用。桌面端关掉了 RunAsNode，
 *   Electron 不能被当成任意 Node 用，所以由主进程自己加载随包的 superhive CLI 跑 `join`，
 *   不开窗口、不占 Dock，也不抢单实例锁。只会运行包里的 CLI，不执行任意脚本。
 */
import {
  app,
  autoUpdater,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  utilityProcess,
  WebContentsView,
  webContents as allWebContents,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type WebContents,
  type WebPreferences,
} from "electron";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkFirewall,
  hostFor,
  loadPublicUrlSetting,
  normalizePublicUrl,
  resolveLanSetting,
  saveLanSetting,
  savePublicUrlSetting,
  type FirewallStatus,
  type LanAccessState,
} from "./lan-access.js";
import {
  connectOrStart,
  displayPath,
  loopbackOrigin,
  processExists,
  readState,
  startServer,
  statePathFor,
  superhiveHome,
  waitForSuccessor,
  type ForkServer,
  type OwnedServer,
  type ServiceState,
} from "./hive-server.js";
import { acquireStartLock } from "./start-lock.js";
import {
  IPC,
  RESTART_CHOICES,
  type AutostartRequest,
  type AutostartState,
  type RestartChoice,
  type RestartResult,
  type ServerInfo,
  type TerminalCreateRequest,
  type TerminalLayoutAction,
  type TakeoverRequest,
  type UpdateCheckNowResult,
  type UpdateSettings,
} from "./ipc-contract.js";
import { imageContextMenu } from "./image-context-menu.js";
import { PagePrompts } from "./page-prompts.js";
import {
  isMicrophoneOnly,
  pagePermissionAllowed,
  type PermissionScope,
} from "./page-permissions.js";
import { parseRemoteErrorAction, remoteErrorHtml, retryTarget } from "./remote-error.js";
import { dockBounds, dockVisible, isCornerDockOpen, parseDockRect } from "./corner-dock.js";
import {
  embedBounds,
  embedHostDetail,
  embedHostScript,
  embedNavigateUrl,
  embedUrl,
  parseEmbedFrame,
  parseRemoteJump,
  parseRemoteSessionTarget,
  remoteJumpScript,
  remoteSessionScript,
  sameRemotePage,
  type EmbedFrame,
  type Rect,
  type RemoteJump,
  type RemoteSessionTarget,
} from "./remote-embed.js";
import { keychainSwitches } from "./keychain.js";
import { remotePageSessions } from "./legacy-remote-sessions.js";
import { createPickFilesHandler, createWorkspaceLookup, readPickedFiles } from "./file-picker.js";
import { createPickFolderHandler } from "./folder-picker.js";
import { createLocalHiveGet, createLocalHiveRequest, localBrowserUrl } from "./local-hive.js";
import { GuestRoomsSync } from "./guest-rooms-sync.js";
import { busyAgentNames, RestartGate } from "./restart-gate.js";
import {
  countLocalAgents,
  readServerHealth,
  stopExternalServer,
  takeoverView,
} from "./version-skew.js";
import { takeOver, TakeoverError } from "./takeover.js";
import { cliAutostartInstalled, disableCliAutostart, systemdStopsAgents } from "./cli-autostart.js";
import {
  DESKTOP_AUTOSTART_FILE,
  desktopAutostartRecord,
  handOverLoginItem,
  loginItemApp,
  loginItemBackend,
  openedAtLogin,
  type LoginItemBackend,
} from "./login-item.js";
import {
  backgroundNotice,
  currentQuitReason,
  needsQuitConfirm,
  quitPromptTexts,
  readStopImpact,
  updateHiveBlockedText,
  updateHiveConfirmTexts,
  trayMenuItems,
  type QuitImpact,
  type QuitReason,
  type TrayHive,
} from "./background.js";
import { isLoopbackOrigin, isTrustedSender, originAnswer, originOf } from "./ipc-guard.js";
import { devMarkerFor, devRenderer } from "./dev-marker.js";
import { createDevViteGuard } from "./dev-vite-guard.js";
import { loginShellEnv, mergePath, mergeProxyEnv } from "./shell-env.js";
import {
  loadSplashTheme,
  parseSplashAction,
  resolveDark,
  saveSplashTheme,
  SPLASH_BACKGROUND,
  SplashController,
  splashHtml,
  splashUpdateScript,
  splashVariant,
  themeFromAppearance,
  type SplashPhase,
  type SplashTheme,
} from "./splash.js";
import { cliUserDataName } from "./cli-mode.js";
import { handleSquirrelEvent, updateExePath } from "./squirrel.js";
import { TerminalManager, type PtySpawn } from "./terminal-manager.js";
import { langFor, retryTimeText, text, type Lang, type TextKey } from "./texts.js";
import {
  defaultAppearance,
  macButtonPosition,
  acceptAppearance,
  overlayOptions,
  titlebarMode,
  titlebarWindowOptions,
  type TitlebarAppearance,
} from "./titlebar.js";
import { TITLEBAR_ARG_PREFIX } from "./titlebar-dom.js";
import {
  compareVersions,
  isAllowedReleaseUrl,
  isValidVersion,
  loadUpdateCache,
  RELEASE_REPO,
  saveUpdateCache,
  UpdateChecker,
} from "./update-check.js";
import { createMacUpdater } from "./mac-update.js";
import { appendLogLine, createWindowsUpdater } from "./win-update.js";
import { UpdateInstaller, type DesktopUpdate, type InstallBackend } from "./update-install.js";
import { loadUpdatePrefs, saveUpdatePrefs, UpdateCoordinator } from "./update-mode.js";
import {
  classifyNetworkError,
  createLauncherPlanLoader,
  createUpdateNetwork,
  type ClientRequestLike,
  type LauncherAccess,
  type UpdateNetwork,
} from "./update-network.js";
import { loadWindowState, restoreBounds, saveWindowState, MIN_SIZE } from "./window-state.js";
import {
  DEEP_LINK_SCHEME,
  REMOTE_PARTITION,
  deepLinkFromArgv,
  describeRoomLink,
  loadRemoteServers,
  normalizeRemoteUrl,
  parseDeepLink,
  remoteWindowTitle,
  saveRemoteServers,
  setRemoteNotify,
  upsertRemoteServer,
  type RemoteServer,
} from "./remote-servers.js";
import type {
  BringAgentRequest,
  JoinRequest,
  JoinRunResult,
  RemoteServerView,
} from "./ipc-contract.js";
import {
  clientDeviceName,
  inspectJoin,
  GUEST_TOKEN_KEY,
  USERNAME_KEY,
  parseStoredValues,
  readStorageScript,
  runJoin,
  storagePageUrl,
  writeStorageScript,
  type RemoteFetch,
  type RemoteJoinDeps,
} from "./remote-join.js";
import {
  applyRoomsReport,
  parseRoomsMessage,
  RemoteOpenGate,
  ROOMS_REPORT_MIN_GAP_MS,
  sameRoomsReport,
  type BringAgentAsk,
  type RemoteRoomsReport,
} from "./remote-rooms.js";
import { REMOTE_UA_TOKEN, RemoteToaster, viewingRemoteRoom } from "./remote-toast.js";
import { bundledRuntime, bundledRuntimeEnv } from "./bundled-node.js";
import { createWhatsNew } from "./whats-new.js";

const CLI_FLAG = "--superhive-cli";
const DOCS_URL = "https://superhive.dev/";
const ISSUES_URL = "https://github.com/wangrongding/SuperHive/issues";
const RELEASES_URL = `https://github.com/${RELEASE_REPO.owner}/${RELEASE_REPO.name}/releases/`;
/** 启动后等一会儿再查新版，不和本机 Hive 启动、网页加载抢 */
const UPDATE_FIRST_CHECK_DELAY_MS = 20_000;
/** 网页载入完多久还没说「画好了」就直接收起加载画面 */
const READY_FALLBACK_MS = 6_000;
const PREFERRED_PORT = Number.parseInt(process.env.SUPERHIVE_DESKTOP_PORT ?? "", 10) || 8787;
/** 连着别人起的 Hive 时多久看一次它的进程还在不在 */
const EXTERNAL_WATCH_MS = 2_000;
/** 读写对方页面存储的脚本跑在哪个隔离的脚本环境里（不是页面自己的；preload 用的是 999） */
const STORAGE_WORLD_ID = 1_042;

/** 打包后的应用根目录（app.asar 或开发时的 .stage/app） */
const appRoot = __dirname;
const superhiveRoot = path.join(appRoot, "superhive");

// Mac 上不碰钥匙串（ad-hoc 签名每个版本都会弹授权框，见 keychain.ts）；命令行模式也是 Electron 起的，一起加
for (const name of keychainSwitches(process.platform)) app.commandLine.appendSwitch(name);

const cliIndex = process.argv.indexOf(CLI_FLAG);
if (cliIndex >= 0) {
  void runCli(process.argv.slice(cliIndex + 1));
} else if (
  !handleSquirrelEvent({
    platform: process.platform,
    argv: process.argv,
    execPath: process.execPath,
    run: runUpdateExe,
    quit: () => app.quit(),
    // 只删指向这个 exe 的登记（Electron 会核对），别的程序或别处装的 SuperHive 登记的不动；
    // 「登录后自动打开」登记的是 Update.exe（见 login-item.ts），卸载后它也没了，一起删掉
    onUninstall: () => {
      app.removeAsDefaultProtocolClient(DEEP_LINK_SCHEME);
      const backend = loginItemBackend({
        platform: process.platform,
        packaged: true,
        isolated: false,
        execPath: process.execPath,
        home: homedir(),
        squirrel: true,
      });
      if (backend.kind === "electron")
        app.setLoginItemSettings({
          openAtLogin: false,
          ...(backend.path ? { path: backend.path } : {}),
          ...(backend.args ? { args: backend.args } : {}),
        });
    },
  })
) {
  runApp();
}

/** Windows 安装 / 卸载时跑 Update.exe 建删快捷方式；最多等 10 秒，跑不起来也照样退出 */
function runUpdateExe(command: string, args: string[], done: () => void): void {
  const timer = setTimeout(done, 10_000);
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", () => {
      clearTimeout(timer);
      done();
    });
    child.once("close", () => {
      clearTimeout(timer);
      done();
    });
  } catch {
    clearTimeout(timer);
    done();
  }
}

async function runCli(args: string[]): Promise<void> {
  // 打包版的 Info.plist 已经不进 Dock；开发时用的 Electron.app 没有这个设置，这里兜底
  app.dock?.hide();
  // 命令行模式不画界面：关掉硬件加速；Chromium 的缓存放到单独目录，不和桌面端、别的 Agent 抢
  app.disableHardwareAcceleration();
  app.setPath("userData", path.join(app.getPath("userData"), "cli", cliUserDataName(args)));
  const cli = path.join(superhiveRoot, "dist", "cli.js");
  // 保留 Electron 的入口，供 join --background 拉起自己时使用。
  process.env.HIVE_LOCAL_AGENT_CLI = JSON.stringify(agentCliCommand());
  process.argv = [process.execPath, cli, ...args];
  try {
    await import(pathToFileURL(cli).href);
  } catch (error) {
    console.error("[superhive-desktop] failed to run CLI:", error);
    app.exit(1);
  }
}

/**
 * 正常打开时把应用放回 Dock 和 Cmd+Tab（打包版 Info.plist 是 LSUIElement）。从「不进 Dock」变成普通应用后，
 * 菜单栏要等应用再激活一次才换成自己的，所以 ready 之后主动激活一下（会抢焦点：登录后在后台打开时不调，
 * 等人第一次打开窗口再调）
 */
let inDock = false;
function showInDock(): void {
  if (process.platform !== "darwin" || !app.dock || inDock) return;
  inDock = true;
  void app.dock.show().then(() => {
    if (app.isReady()) app.focus({ steal: true });
    else void app.whenReady().then(() => app.focus({ steal: true }));
  });
}

/** 本机 Agent 的启动命令：开发时 Electron 要带上应用目录 */
function agentCliCommand(): string[] {
  return app.isPackaged
    ? [process.execPath, CLI_FLAG]
    : [process.execPath, app.getAppPath(), CLI_FLAG];
}

function runApp(): void {
  // 指定了别的数据目录（测试、并排跑第二份）时，Electron 自己的用户目录也跟着分开：
  // 单实例锁、窗口位置都按用户目录算，不然会被正在用的那份桌面端挡住直接退出
  if (process.env.SUPERHIVE_DESKTOP_DATA_DIR) {
    app.setPath("userData", path.join(superhiveHome(), "desktop-user-data"));
  }
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  // Info.plist 里设了 LSUIElement（不进 Dock，见 forge.config.cjs）：正常打开的桌面端自己把图标放回 Dock。
  // 等 ready 之后再放（whenReady 里）：macOS 的 wasOpenedAtLogin 那时才查得准，登录后在后台打开的先不放、
  // 不抢焦点，等人打开窗口时再放（showMainWindow）。重复打开时第二份在单实例锁那里就退了，不会闪一下图标
  // 所有渲染进程都进沙箱
  app.enableSandbox();

  let lang: Lang = "en";
  const t = (key: TextKey, params?: Record<string, string>) => text(lang, key, params);

  let mainWindow: BrowserWindow | undefined;
  /**
   * 主窗口的页面；主窗口已经销毁时是 undefined。不要直接写 mainWindow?.webContents：窗口销毁后再取
   * webContents 会抛「Object has been destroyed」，Electron 弹出报错框挡住退出（比如退出时主窗口先关、
   * 单独开的别人服务器窗口随后关掉，又给主窗口推一次房间列表）
   */
  function mainContents(): WebContents | undefined {
    const window = mainWindow;
    if (!window || window.isDestroyed()) return undefined;
    const contents = window.webContents;
    return contents.isDestroyed() ? undefined : contents;
  }
  /** 启动加载画面：主窗口里盖在网页上面的一层 */
  let splash: { view: WebContentsView; controller: SplashController } | undefined;
  /** 网页加载完还没说「画好了」时的兜底计时（老版本网页没有 ready 接口） */
  let readyFallback: NodeJS.Timeout | undefined;
  /** 当前允许拿到终端能力的页面来源（本机 Hive 的回环地址） */
  let allowedOrigin: string | undefined;
  // 开发窗口的页面来自 Vite，文件、终端工作目录等请求仍然只发往 Hive。
  let hiveOrigin: string | undefined;
  const devLauncher = !app.isPackaged && process.env.SUPERHIVE_DESKTOP_DEV_PID;
  const trustedIds = new Set<number>();
  let owned: OwnedServer | undefined;
  /** 窗口里的 Hive 是自己起的还是连上已有的：状态栏写明 */
  let serverInfo: ServerInfo | undefined;
  let quitting = false;
  let shutdownPhase: "idle" | "cleanup" | "quit" = "idle";
  const dataDir = superhiveHome();
  let secretDataDir = dataDir;
  const readConnectedLocalSecret = (): string | undefined => {
    try {
      const value = readFileSync(path.join(secretDataDir, "local-secret"), "utf8").trim();
      return value || undefined;
    } catch {
      return undefined;
    }
  };
  const setDevSecretDir = (repo: string | undefined) => {
    if (repo) {
      const legacyDir = path.join(repo, "apps", "server", "data");
      if (
        existsSync(path.join(legacyDir, "hive.sqlite")) &&
        existsSync(path.join(legacyDir, "local-secret"))
      ) {
        secretDataDir = legacyDir;
        return;
      }
    }
    secretDataDir = dataDir;
  };

  // ---------- 终端 ----------
  let ptySpawn: PtySpawn | undefined;
  const loadPty = (): PtySpawn => {
    if (!ptySpawn) {
      // 原生模块，按需加载：加载失败只影响终端，不影响主界面
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pty = require("node-pty") as { spawn: PtySpawn };
      ptySpawn = pty.spawn.bind(pty);
    }
    return ptySpawn;
  };
  // 输出按一个事件循环批量发送，避免大量输出时 IPC 消息过多
  const pending = new Map<string, { ownerId: number; chunks: string[] }>();
  let flushScheduled = false;
  const flush = () => {
    flushScheduled = false;
    for (const [id, entry] of pending) {
      const contents = allWebContents.fromId(entry.ownerId);
      if (contents && !contents.isDestroyed())
        contents.send(IPC.terminalData, id, entry.chunks.join(""));
    }
    pending.clear();
  };
  const terminals = new TerminalManager({
    spawn: (file, args, options) => loadPty()(file, args, options),
    env: () => process.env,
    sink: {
      data(ownerId, id, data) {
        const entry = pending.get(id) ?? { ownerId, chunks: [] };
        entry.chunks.push(data);
        pending.set(id, entry);
        if (!flushScheduled) {
          flushScheduled = true;
          setTimeout(flush, 5);
        }
      },
      exit(ownerId, id, exitCode, signal) {
        flush();
        const contents = allWebContents.fromId(ownerId);
        if (contents && !contents.isDestroyed())
          contents.send(IPC.terminalExit, { id, exitCode, ...(signal ? { signal } : {}) });
      },
    },
  });

  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    isTrustedSender(event, { origin: allowedOrigin, webContentsIds: trustedIds });

  // ---------- 要问人时在网页里问，不弹系统对话框（什么时候退回系统对话框见 page-prompts.ts） ----------
  const pagePrompts = new PagePrompts({
    hasWindow: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
    send: (prompt) => {
      const contents = mainContents();
      if (!contents || contents.isDestroyed()) return false;
      contents.send(IPC.promptRequest, prompt);
      return true;
    },
  });
  ipcMain.on(IPC.promptListen, (event, on: unknown) => {
    if (trusted(event)) pagePrompts.listen(on === true);
  });
  ipcMain.on(IPC.bringAgentListen, (event, on: unknown) => {
    if (trusted(event)) setBringAgentListening(on === true);
  });
  ipcMain.on(IPC.promptAnswer, (event, reply: unknown) => {
    if (trusted(event)) pagePrompts.answer(reply);
  });

  ipcMain.handle(IPC.terminalCreate, (event, request: TerminalCreateRequest) => {
    if (!trusted(event)) throw new Error("Forbidden");
    return terminals.create(event.sender.id, request ?? {});
  });
  ipcMain.on(IPC.terminalWrite, (event, id: unknown, data: unknown) => {
    if (trusted(event)) terminals.write(event.sender.id, id, data);
  });
  ipcMain.on(IPC.terminalResize, (event, id: unknown, cols: unknown, rows: unknown) => {
    if (trusted(event)) terminals.resize(event.sender.id, id, cols, rows);
  });
  ipcMain.on(IPC.terminalKill, (event, id: unknown) => {
    if (trusted(event)) terminals.kill(event.sender.id, id);
  });
  ipcMain.handle(IPC.terminalList, (event) => {
    if (!trusted(event)) throw new Error("Forbidden");
    return terminals.list(event.sender.id);
  });
  ipcMain.handle(IPC.terminalAttach, (event, id: unknown) => {
    if (!trusted(event)) throw new Error("Forbidden");
    const result = terminals.attach(event.sender.id, id);
    // 还没发出去的输出已经包含在回放里，别再发一遍
    if (result) pending.delete(result.id);
    return result ?? null;
  });

  // ---------- 输入框「添加附件」：系统选文件窗口默认打开房间工作区 ----------
  // 网页只给房间 ID；起始目录由主进程自己向本机 Hive 查，选中的文件按上传上限读回去
  const roomWorkspace = createWorkspaceLookup({
    origin: () => hiveOrigin,
    fetch,
    localSecret: readConnectedLocalSecret,
  });
  ipcMain.handle(
    IPC.pickFiles,
    createPickFilesHandler<IpcMainInvokeEvent>({
      trusted,
      roomWorkspace,
      home: homedir,
      isDirectory: async (target) => (await stat(target)).isDirectory(),
      title: () => t("pickAttachments"),
      showDialog: (event, { title, defaultPath, multiple }) => {
        const options: Electron.OpenDialogOptions = {
          title,
          defaultPath,
          properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
        };
        const owner = BrowserWindow.fromWebContents(event.sender);
        return owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options);
      },
      readFiles: (paths) =>
        readPickedFiles(paths, {
          stat,
          readFile: async (file) => new Uint8Array(await readFile(file)),
        }),
    }),
  );

  // ---------- 工作区、工作目录「选择文件夹…」：系统选文件夹窗口 ----------
  // 网页给的路径（输入框里现在填的）只用来决定从哪打开；交回去的只有人在对话框里选的那个文件夹
  ipcMain.handle(
    IPC.pickFolder,
    createPickFolderHandler<IpcMainInvokeEvent>({
      trusted,
      home: homedir,
      isDirectory: async (target) => (await stat(target)).isDirectory(),
      title: () => t("pickFolder"),
      showDialog: (event, { title, defaultPath }) => {
        const options: Electron.OpenDialogOptions = {
          title,
          defaultPath,
          properties: ["openDirectory", "createDirectory"],
          // macOS 的选文件窗口不显示标题，说明写在 message 里；确认按钮默认写「打开」，改成「选择」
          ...(process.platform === "darwin"
            ? { message: title, buttonLabel: t("pickFolderButton") }
            : {}),
        };
        const owner = BrowserWindow.fromWebContents(event.sender);
        return owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options);
      },
    }),
  );

  // ---------- 检查新版、应用内更新 ----------
  // 打包后的正式版才查；开发时设 SUPERHIVE_DESKTOP_UPDATE_CHECK=1 也查，设 0 一律不查
  const updateCheckDisabledByEnv = process.env.SUPERHIVE_DESKTOP_UPDATE_CHECK === "0";
  const updateCheckEnabled =
    process.env.SUPERHIVE_DESKTOP_UPDATE_CHECK === "1" ||
    (app.isPackaged && !updateCheckDisabledByEnv);
  let updates: UpdateChecker | undefined;
  let coordinator: UpdateCoordinator | undefined;
  /**
   * 更新后右下角「已更新到 x」卡片的客户端那一半（见 whats-new.ts）：和检查更新一样只在正式版上做。
   * 启动时（开窗口之前）就看是不是第一次装，第一次装的这一版不出
   */
  const whatsNew = updateCheckEnabled
    ? createWhatsNew({
        file: path.join(app.getPath("userData"), "whats-new.json"),
        version: app.getVersion(),
        usedBefore: ["window-state.json", "desktop-update.json"].map((name) =>
          path.join(app.getPath("userData"), name),
        ),
      })
    : undefined;
  /** 能凭启动口令问本机 Server 的：自己起的 Server，或连上的 hive start 起的（口令在 server.json 里） */
  const launcherAccess = (): LauncherAccess | undefined => {
    if (owned?.state.shutdownToken)
      return { origin: owned.origin, token: owned.state.shutdownToken };
    const state = readState(statePathFor(dataDir));
    if (!state?.shutdownToken || !hiveOrigin) return undefined;
    return loopbackOrigin(state.healthUrl) === hiveOrigin
      ? { origin: hiveOrigin, token: state.shutdownToken }
      : undefined;
  };
  let network: UpdateNetwork | undefined;
  /**
   * 更新相关的日志：主进程控制台 + `<userData>/updates/install.log`（打包版看不到控制台；Mac 的替换脚本也写这个文件）。
   * 只写打码后的代理地址、Release 地址和报错，不写账号密码
   */
  const updateLog = (line: string) => {
    console.log(`[superhive-desktop] ${line}`);
    appendLogLine(path.join(app.getPath("userData"), "updates", "install.log"), line);
  };
  /**
   * 检查更新、下载更新包都走这里：专用的不落盘 session，按底栏「网络代理」的设置走（见 update-network.ts）。
   * 走 Chromium 的网络栈，GitHub 跳转到下载服务器也照常跟
   */
  const updateNetwork = (): UpdateNetwork => {
    if (network) return network;
    const updateSession = session.fromPartition("superhive-update");
    network = createUpdateNetwork({
      loadPlan: createLauncherPlanLoader({ access: launcherAccess, fetch }),
      session: updateSession,
      // Electron 的 IncomingMessage 就是 Node 的 Readable（net.fetch 里也是这样转成 Web 流的）
      request: (options) =>
        net.request({ ...options, session: updateSession }) as unknown as ClientRequestLike,
      log: updateLog,
    });
    return network;
  };
  const updateChecker = (): UpdateChecker => {
    const file = () => path.join(app.getPath("userData"), "desktop-update.json");
    updates ??= new UpdateChecker({
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      fetch: (url, init) => updateNetwork().fetch(url, init),
      load: () => loadUpdateCache(file()),
      save: (cache) => saveUpdateCache(file(), cache),
      log: updateLog,
    });
    return updates;
  };
  /** 应用内更新只在打包后的正式版上做：开发版没有 .app / Update.exe 可替换 */
  let resolvedBackend: InstallBackend | undefined;
  let backendResolved = false;
  const installBackend = (): InstallBackend | undefined => {
    if (backendResolved) return resolvedBackend;
    backendResolved = true;
    if (!app.isPackaged) return undefined;
    if (process.platform === "darwin" && process.arch === "arm64") {
      const updatesDir = path.join(app.getPath("userData"), "updates");
      resolvedBackend = createMacUpdater({
        exePath: process.execPath,
        pid: process.pid,
        workDir: path.join(updatesDir, "work"),
        logFile: path.join(updatesDir, "install.log"),
        fetch: (url, init) => updateNetwork().fetch(url, init),
        classify: classifyNetworkError,
        log: updateLog,
        quit: () => {
          quitReason = "update";
          app.quit();
        },
      });
      return resolvedBackend;
    }
    if (process.platform === "win32" && process.arch === "x64") {
      resolvedBackend = createWindowsUpdater({
        execPath: process.execPath,
        updater: () => autoUpdater,
        fetch: (url, init) => updateNetwork().fetch(url, init),
        classify: classifyNetworkError,
        workDir: path.join(app.getPath("userData"), "updates", "win"),
        log: updateLog,
        // quitAndInstall 先关窗口、后发 before-quit：在它之前就标好，关窗口时是真关、退出时不问
        beforeRestart: () => {
          const before = { quitReason, quitting };
          quitReason = "update";
          quitting = true;
          return () => {
            ({ quitReason, quitting } = before);
          };
        },
      });
      return resolvedBackend;
    }
    return undefined;
  };
  let installer: UpdateInstaller | undefined;
  const updateInstaller = (): UpdateInstaller => {
    installer ??= new UpdateInstaller({
      backend: installBackend(),
      onStateChange: (version, state) => coordinator?.onInstallerStateChange(version, state),
      onChange: () => pushUpdate(),
      proxy: () => network?.current(),
    });
    return installer;
  };

  // 「重启以更新」前先看本机 Agent 有没有在执行任务（口径和网页版更新一致，见 restart-gate.ts）；
  // 连着别人起的 Hive 时也问得到（换 Server 前数本机 Agent 用，见 version-skew.ts）
  const localHive = createLocalHiveGet({
    origin: () =>
      owned?.origin ?? (serverInfo?.kind === "connected" ? serverInfo.origin : undefined),
    fetch,
    localSecret: readConnectedLocalSecret,
    timeoutMs: 5_000,
  });
  /** 往本机 Hive 写的（把访客身份同步过去，见 guest-rooms-sync.ts） */
  const localHiveRequest = createLocalHiveRequest({
    origin: () =>
      owned?.origin ?? (serverInfo?.kind === "connected" ? serverInfo.origin : undefined),
    fetch,
    localSecret: readConnectedLocalSecret,
    timeoutMs: 15_000,
  });
  /** 访客身份同步给本机 Hive（网页版侧栏也列出这些房间）；joinDeps 建好后才有（在下面 joinDeps 那里放进来） */
  const guestSyncSlot: { sync?: GuestRoomsSync; started: boolean } = { started: false };
  let gate: RestartGate | undefined;
  const restartGate = (): RestartGate => {
    gate ??= new RestartGate({
      ready: () => installer?.phase === "ready",
      restart: () => installer?.restart() ?? false,
      // 连的是别人起的 Hive（hive start）：退出桌面端不会停掉它，Agent 不受影响
      busyAgents: async () => (owned ? busyAgentNames(await localHive("/api/local/agents")) : []),
      onChange: () => pushUpdate(),
    });
    return gate;
  };
  const updateModeFile = () => path.join(app.getPath("userData"), "desktop-update-mode.json");
  const updateCoordinator = (): UpdateCoordinator => {
    coordinator ??= new UpdateCoordinator({
      enabled: updateCheckEnabled,
      disabledReason: updateCheckDisabledByEnv ? "disabled" : "dev",
      unsupportedMessage: () => t("updateModeUnsupported"),
      checker: updateChecker,
      installer: updateInstaller,
      installUnavailableReason: () => {
        const backend = installBackend();
        return backend ? backend.unavailableReason() : "not-installed";
      },
      restartWait: () => gate?.view(),
      loadPrefs: () => loadUpdatePrefs(updateModeFile()),
      savePrefs: (prefs) => saveUpdatePrefs(updateModeFile(), prefs),
      onUpdateChange: () => pushUpdate(),
      onSettingsChange: () => pushUpdateSettings(),
      log: updateLog,
      firstCheckDelayMs: UPDATE_FIRST_CHECK_DELAY_MS,
    });
    return coordinator;
  };
  /** 交给网页的新版信息：检查结果 + 应用内更新的状态（含等 Agent 做完再重启） */
  const updateSnapshot = (): DesktopUpdate | null => updateCoordinator().snapshot();
  let lastSentUpdate: string | undefined;
  /** 把当前新版信息和安装进度告诉主窗口里的网页（和上次一样就不发） */
  const pushUpdate = () => {
    const snapshot = updateSnapshot();
    const key = JSON.stringify(snapshot);
    if (key === lastSentUpdate) return;
    const contents = mainContents();
    if (!allowedOrigin || !contents || contents.isDestroyed()) return;
    lastSentUpdate = key;
    contents.send(IPC.updateChanged, snapshot);
  };
  const pushUpdateSettings = (settings: UpdateSettings = updateCoordinator().settings()) => {
    const contents = mainContents();
    if (!allowedOrigin || !contents || contents.isDestroyed()) return;
    contents.send(IPC.updateSettingsChanged, settings);
  };
  /** 「下载并更新」：只认当前可见的版本，要下载的包由主进程自己从检查结果里挑 */
  const startInstall = (version: unknown): boolean =>
    updateCoordinator().startManualInstall(version);
  ipcMain.handle(IPC.updateGet, (event) => {
    if (!trusted(event)) throw new Error("Forbidden");
    if (!updateCheckEnabled) return null;
    const snapshot = updateSnapshot();
    lastSentUpdate = JSON.stringify(snapshot);
    return snapshot;
  });
  ipcMain.handle(IPC.updateOpen, (event, target: unknown) => {
    if (!trusted(event) || !updateCheckEnabled) return false;
    // 地址只从主进程自己的检查结果里取，网页传什么都不会被当成地址
    const url = updateCoordinator().urlFor(target);
    if (!isAllowedReleaseUrl(url)) return false;
    void shell.openExternal(url);
    return true;
  });
  ipcMain.handle(IPC.updateDismiss, (event, version: unknown) => {
    if (!trusted(event) || !updateCheckEnabled) return false;
    return updateCoordinator().dismiss(version);
  });
  // 客户端更新到了哪一版、还没看过：网页在右下角出「已更新到 x」（和 Hive 那边的合成一张）
  ipcMain.handle(IPC.updateWhatsNew, (event) => {
    if (!trusted(event)) throw new Error("Forbidden");
    return whatsNew?.pending() ?? null;
  });
  ipcMain.handle(IPC.updateWhatsNewSeen, (event, version: unknown) => {
    if (!trusted(event)) return false;
    return whatsNew?.markSeen(version) ?? false;
  });
  ipcMain.handle(IPC.updateInstall, (event, version: unknown) => {
    if (!trusted(event) || !updateCheckEnabled) return false;
    return startInstall(version);
  });
  // 「取消」下载：回到「有新版本」，下了一半的文件删掉，且本版不再自动下载
  ipcMain.handle(IPC.updateCancel, (event) => {
    if (!trusted(event) || !updateCheckEnabled) return false;
    return updateCoordinator().cancelInstall();
  });
  ipcMain.handle(IPC.updateSettingsGet, (event): UpdateSettings => {
    if (!trusted(event)) throw new Error("Forbidden");
    return updateCoordinator().settings();
  });
  ipcMain.handle(IPC.updateSettingsSet, (event, mode: unknown): UpdateSettings => {
    if (!trusted(event)) throw new Error("Forbidden");
    return updateCoordinator().setMode(mode);
  });
  ipcMain.handle(
    IPC.updateRestart,
    async (event, choice: unknown): Promise<boolean | RestartResult> => {
      if (!trusted(event) || !updateCheckEnabled) return false;
      // 老网页（连的是老版本 Hive）不带选择：它的卡片里没有「等不等 Agent」这一步，网页里没法问，
      // 有 Agent 在忙时只能弹系统对话框问。现在的网页都带选择，在右下角卡片里问
      if (choice === undefined) {
        void confirmRestart();
        return true;
      }
      if (!RESTART_CHOICES.includes(choice as RestartChoice)) return false;
      return restartGate().request(choice as RestartChoice);
    },
  );
  ipcMain.handle(IPC.updateCancelRestart, (event) => {
    if (!trusted(event) || !updateCheckEnabled) return false;
    return gate?.cancel() ?? false;
  });
  ipcMain.handle(IPC.serverInfo, async (event): Promise<ServerInfo | null> => {
    if (!trusted(event)) throw new Error("Forbidden");
    return serverInfoNow();
  });
  ipcMain.handle(IPC.serverTakeover, async (event, request: unknown): Promise<ServerInfo> => {
    if (!trusted(event)) throw new Error("Forbidden");
    const autostart = (request as TakeoverRequest | null | undefined)?.autostart === true;
    return takeOverExternal({ autostart });
  });
  ipcMain.handle(IPC.autostartGet, (event): AutostartState => {
    if (!trusted(event)) throw new Error("Forbidden");
    return autostartState();
  });
  ipcMain.handle(IPC.autostartSet, (event, request: unknown): AutostartState => {
    if (!trusted(event)) throw new Error("Forbidden");
    const value = (request ?? {}) as Partial<AutostartRequest>;
    if (typeof value.enabled !== "boolean") throw new Error("Bad request");
    return setAutostart({ enabled: value.enabled, replaceCli: value.replaceCli === true });
  });
  ipcMain.handle(IPC.autostartOpenSettings, async (event): Promise<boolean> => {
    if (!trusted(event)) throw new Error("Forbidden");
    return openLoginItemsSettings();
  });
  ipcMain.handle(IPC.lanGet, (event): LanAccessState => {
    if (!trusted(event)) throw new Error("Forbidden");
    return lanState();
  });
  ipcMain.handle(IPC.lanSet, async (event, enabled: unknown): Promise<LanAccessState> => {
    if (!trusted(event)) throw new Error("Forbidden");
    if (typeof enabled !== "boolean" || !owned || lanRestarting || enabled === lanEnabled)
      return lanState();
    lanEnabled = enabled;
    saveLanSetting(lanFile(), enabled);
    await relaunchOwned();
    return lanState();
  });
  // 「对外访问地址」：和局域网开关一样交接重启内置 Server，Agent 不断
  ipcMain.handle(IPC.lanPublicUrl, async (event, value: unknown): Promise<LanAccessState> => {
    if (!trusted(event)) throw new Error("Forbidden");
    const normalized = typeof value === "string" ? normalizePublicUrl(value) : undefined;
    if (!normalized) throw new Error("Invalid URL: use http:// or https:// with a host only");
    if (!owned || lanRestarting || normalized.url === publicUrlSetting) return lanState();
    publicUrlSetting = normalized.url;
    savePublicUrlSetting(publicUrlFile(), normalized.url);
    await relaunchOwned();
    return lanState();
  });
  // 只读查 Windows 防火墙有没有拦这个 exe（Server 是它的 utility 子进程，规则也记在它名下）
  ipcMain.handle(IPC.lanFirewall, async (event): Promise<FirewallStatus | null> => {
    if (!trusted(event)) throw new Error("Forbidden");
    if (lanEnabled !== true) return null;
    return checkFirewall({
      platform: process.platform,
      program: process.execPath,
      run: (script, env) =>
        new Promise((resolve, reject) => {
          execFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
            { env: { ...process.env, ...env }, windowsHide: true, timeout: 30_000 },
            (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
          );
        }),
    });
  });
  /** 人主动检查（菜单、网页按钮）：马上查，忽略过的版本重新提示，并把结果推给网页 */
  const manualUpdateCheck = () => updateCoordinator().checkNow();
  // 网页状态栏「检查更新」：结果由网页在右下角提示，不弹系统对话框
  ipcMain.handle(IPC.updateCheckNow, async (event): Promise<UpdateCheckNowResult> => {
    if (!trusted(event)) throw new Error("Forbidden");
    const currentVersion = app.getVersion();
    if (!updateCheckEnabled) return { status: "disabled", currentVersion };
    const { checker, info } = await manualUpdateCheck();
    const status = info ? "available" : checker.lastCheckFailed ? "failed" : "latest";
    // 没查成时告诉网页走的是哪种代理；被 GitHub 限流时说几点能再查
    const proxy = status === "failed" ? network?.current() : undefined;
    const failure = status === "failed" ? checker.lastFailure : undefined;
    return {
      status,
      currentVersion,
      ...(proxy ? { proxy } : {}),
      ...(failure?.reason === "rate-limited"
        ? { reason: failure.reason, ...(failure.retryAt ? { retryAt: failure.retryAt } : {}) }
        : {}),
    };
  });

  const showUpdateBox = (options: Electron.MessageBoxOptions) => {
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    return owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options);
  };
  const agentList = (agents: string[]) =>
    agents.length ? agents.join(lang === "zh" ? "、" : ", ") : t("localAgents");

  /**
   * 系统对话框里的「重启以更新」：只在网页里问不了时用（老网页点「重启以更新」、菜单「检查新版本…」
   * 退回系统对话框时）。有本机 Agent 在执行任务时先问，选项和网页里的卡片一样；已经在等或等超时了，就问接着怎么办。
   */
  async function confirmRestart(): Promise<void> {
    const restarter = restartGate();
    const wait = restarter.view();
    if (wait?.phase === "waiting") {
      const { response } = await showUpdateBox({
        type: "info",
        message: t("updateWaitingTitle"),
        detail: t("updateWaitingDetail", { agents: agentList(wait.agents) }),
        buttons: [t("updateKeepWaiting"), t("updateRestartNow"), t("updateStopWaiting")],
        defaultId: 0,
        cancelId: 0,
      });
      if (response === 1) await restarter.request("now");
      else if (response === 2) restarter.cancel();
      return;
    }
    if (wait?.phase === "timeout") {
      const { response } = await showUpdateBox({
        type: "warning",
        message: t("updateTimeoutTitle"),
        detail: t("updateTimeoutDetail", { agents: agentList(wait.agents) }),
        buttons: [t("updateWaitMore"), t("updateRestartNow"), t("updateLater")],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 0) await restarter.request("wait");
      else if (response === 1) await restarter.request("now");
      else restarter.cancel();
      return;
    }
    const result = await restarter.request("check");
    if (result.status !== "busy") return;
    const { response } = await showUpdateBox({
      type: "warning",
      message: t("updateBusyTitle"),
      detail: t("updateBusyDetail", { agents: agentList(result.agents) }),
      buttons: [t("updateWaitRestart"), t("updateRestartNow"), t("cancel")],
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 0) {
      // 等待进度在主窗口右下角的卡片里看，可以随时取消
      await restarter.request("wait");
      showMainWindow();
    } else if (response === 1) await restarter.request("now");
  }

  /**
   * 菜单「检查新版本…」：不管上次什么时候查过，马上查一次，并且一定给个答复。
   * 交给主窗口里的网页做，和状态栏「检查更新」同一套：结果在右下角提示，有新版本打开更新弹窗，
   * 下载进度、「重启以更新」、有 Agent 在忙时等不等，都在右下角的卡片里。网页还没画好就等画好；
   * 网页里做不了（没有主窗口、加载画面停在出错页上、老版本 Hive 的网页）才用系统对话框
   */
  async function checkUpdatesNow(): Promise<void> {
    showMainWindow();
    const outcome = await pagePrompts.ask({ kind: "update-check" });
    if (!outcome.handled) await checkUpdatesInDialogs();
  }

  /** 网页里做不了时：用系统对话框给「检查新版本…」的答复 */
  async function checkUpdatesInDialogs(): Promise<void> {
    const { checker, info } = await manualUpdateCheck();
    const current = app.getVersion();
    if (info) {
      const install = updateInstaller().view(info.version, checker.installPackage());
      if (install.state.phase === "ready") {
        // 已经在等 Agent 做完：不再问一遍「重启以更新」，直接问接着怎么办
        if (gate?.view()) {
          await confirmRestart();
          return;
        }
        const { response } = await showUpdateBox({
          type: "info",
          message: t("updateReadyTitle", { version: info.version }),
          detail: t("updateReadyDetail"),
          buttons: [t("updateRestart"), t("updateLater")],
          defaultId: 0,
          cancelId: 1,
        });
        if (response === 0) await confirmRestart();
        return;
      }
      if (install.state.phase === "downloading" || install.state.phase === "verifying") {
        showMainWindow();
        return;
      }
      const { response } = await showUpdateBox({
        type: "info",
        message: t("updateAvailableTitle", { version: info.version }),
        detail: t(install.available ? "updateAvailableInstallDetail" : "updateAvailableDetail", {
          current,
        }),
        buttons: [t(install.available ? "updateInstall" : "updateDownload"), t("updateLater")],
        defaultId: 0,
        cancelId: 1,
      });
      if (response !== 0) return;
      if (install.available && startInstall(info.version)) {
        // 进度在侧栏的「有新版本」入口里看
        showMainWindow();
        return;
      }
      const url = checker.urlFor("download");
      if (isAllowedReleaseUrl(url)) void shell.openExternal(url);
    } else if (checker.lastCheckFailed) {
      const failure = checker.lastFailure;
      const { response } = await showUpdateBox({
        type: "warning",
        message: t("updateFailed"),
        detail:
          failure?.reason !== "rate-limited"
            ? t("updateFailedDetail")
            : failure.retryAt
              ? t("updateRateLimitedDetail", { time: retryTimeText(failure.retryAt, lang) })
              : t("updateRateLimitedSoonDetail"),
        buttons: [t("updateOpenReleases"), t("ok")],
        defaultId: 1,
        cancelId: 1,
      });
      if (response === 0) void shell.openExternal(RELEASES_URL);
    } else {
      await showUpdateBox({
        type: "info",
        message: t("updateNone"),
        detail: t("updateNoneDetail", { current }),
        buttons: [t("ok")],
      });
    }
  }

  // preload 问自己能不能拿到桌面端能力：只回答主窗口的顶层框架，而且页面已经在本机 Hive 上
  ipcMain.on(IPC.originQuery, (event) => {
    event.returnValue = originAnswer(event, { origin: allowedOrigin, webContentsIds: trustedIds });
  });
  ipcMain.on(IPC.appReady, (event) => {
    if (!trusted(event)) return;
    splash?.controller.ready();
    mainPageReady = true;
    pagePrompts.ready();
    // 本机页面画好了（本机 Hive 已经在跑）：把分区里的访客身份同步过去，每次启动一次，不抢首屏
    const guestSync = guestSyncSlot.sync;
    if (!guestSyncSlot.started && guestSync) {
      guestSyncSlot.started = true;
      setTimeout(() => void guestSync.start().catch(() => undefined), 3_000);
    }
    if (pendingJoin) {
      event.sender.send(IPC.joinRequest, pendingJoin);
      pendingJoin = undefined;
    }
  });

  // ---------- 标题栏 ----------
  const titlebar = titlebarMode(process.platform, process.env);
  let appearance: TitlebarAppearance | undefined;
  /** 上次网页的主题（深 / 浅 / 跟随系统），启动加载画面和窗口底色第一帧就用它 */
  let splashTheme: SplashTheme = "system";
  const splashThemeFile = () => path.join(app.getPath("userData"), "splash-theme.json");
  const prefersDark = () => resolveDark(splashTheme, nativeTheme.shouldUseDarkColors);
  const currentAppearance = () => appearance ?? defaultAppearance(prefersDark());
  /** 把网页的顶栏外观套到窗口上：macOS 挪红黄绿按钮，Windows / Linux 改 overlay 配色和高度 */
  const applyAppearance = (window: BrowserWindow) => {
    if (window.isDestroyed()) return;
    const current = currentAppearance();
    if (titlebar === "mac") {
      window.setWindowButtonPosition(macButtonPosition(current.height));
    } else if (titlebar === "overlay") {
      try {
        window.setTitleBarOverlay(overlayOptions(current, window.isFocused()));
      } catch {
        // 个别 Linux 窗口管理器不支持 overlay：按钮仍是 Electron 自己画的默认样式，不影响使用
      }
    }
  };
  ipcMain.on(IPC.titlebarAppearance, (event, input: unknown) => {
    const parsed = acceptAppearance(event, input, {
      origin: allowedOrigin,
      webContentsIds: trustedIds,
    });
    if (!parsed) return;
    appearance = parsed;
    const theme = themeFromAppearance(parsed.color, nativeTheme.shouldUseDarkColors);
    if (theme !== splashTheme) {
      splashTheme = theme;
      saveSplashTheme(splashThemeFile(), theme);
    }
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window) applyAppearance(window);
  });

  // ---------- 安全：所有 webContents 统一限制 ----------
  /** 这个 webContents 只能待在哪个来源：别人的服务器窗口（及其弹窗）是对方的地址，其余是本机 Hive */
  const homeOrigin = (contents: WebContents): string | undefined =>
    remoteOrigins.get(contents.id) ?? allowedOrigin;
  const sameOriginUrl = (contents: WebContents, url: string): boolean => {
    const home = homeOrigin(contents);
    if (!home) return false;
    if (url.startsWith("blob:")) {
      try {
        return new URL(url).origin === home;
      } catch {
        return false;
      }
    }
    return originOf(url) === home;
  };
  const isDeepLink = (url: string) => url.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}:`);
  const openExternal = (url: string) => {
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
  };
  const popupPreferences: WebPreferences = {
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    spellcheck: false,
  };
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("will-navigate", (event) => {
      // 读写对方存储的那一页哪儿也不去，也不替它处理链接
      if (storageProbes.has(contents.id)) {
        event.preventDefault();
        return;
      }
      if (sameOriginUrl(contents, event.url)) return;
      event.preventDefault();
      // 页面里的 superhive:// 链接（比如别人房间里「用客户端带 Agent 加入」）交给自己处理
      if (isDeepLink(event.url)) handleDeepLink(event.url);
      else openExternal(event.url);
    });
    contents.on("will-redirect", (event) => {
      if (storageProbes.has(contents.id)) event.preventDefault();
      else if (event.isMainFrame && !sameOriginUrl(contents, event.url)) event.preventDefault();
    });
    contents.setWindowOpenHandler((details) => {
      const { url } = details;
      if (storageProbes.has(contents.id)) return { action: "deny" };
      // 本机页面要把右下角那一列盖到别人的房间上面（见 corner-dock.ts）：不开窗口，放进主窗口里透明的一小块。
      // 只认主窗口的本机页面；不给 preload
      if (isCornerDockOpen(details)) {
        if (contents !== mainContents()) return { action: "deny" };
        return {
          action: "allow",
          overrideBrowserWindowOptions: { show: false, webPreferences: popupPreferences },
          createWindow: (options) =>
            createCornerDock((options as { webContents?: WebContents }).webContents),
        };
      }
      // 同源的新窗口（附件预览、导出）照常打开，但不带 preload，拿不到终端
      if (sameOriginUrl(contents, url)) {
        const remote = remoteOrigins.has(contents.id);
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            webPreferences: remote
              ? { ...popupPreferences, partition: REMOTE_PARTITION }
              : popupPreferences,
          },
        };
      }
      if (isDeepLink(url)) handleDeepLink(url);
      else openExternal(url);
      return { action: "deny" };
    });
    // Electron 没有原生右键菜单：网页不接管的图片右击，补上「复制图片」「图片另存为」
    contents.on("context-menu", (_event, params) => {
      const items = imageContextMenu(
        params,
        {
          copyImageAt: (x, y) => contents.copyImageAt(x, y),
          downloadURL: (url) => contents.downloadURL(url),
        },
        { copyImage: t("copyImage"), saveImageAs: t("saveImageAs") },
      );
      if (!items) return;
      const window = BrowserWindow.fromWebContents(contents);
      Menu.buildFromTemplate(items).popup(window ? { window } : {});
    });
    // 别人服务器窗口里弹出的窗口也只能待在对方的地址上
    contents.on("did-create-window", (child) => {
      const origin = remoteOrigins.get(contents.id);
      if (!origin) return;
      const id = child.webContents.id;
      remoteOrigins.set(id, origin);
      child.once("closed", () => remoteOrigins.delete(id));
    });
    // 别人的页面汇报房间列表、说「打开这个房间」：对方窗口没有 preload，这是页面能给主进程的唯一通道（见 remote-rooms.ts）。
    // 只认远程窗口的主框架、debug 级别、带前缀、过校验的；别的 webContents（本机页面、加载画面）发的什么都不做
    contents.on("console-message", (details) => {
      const origin = remoteOrigins.get(contents.id);
      let mainFrame = false;
      try {
        mainFrame = !details.frame.parent;
      } catch {
        // 框架已经销毁
      }
      const parsed = parseRoomsMessage({
        origin,
        level: details.level,
        mainFrame,
        message: details.message,
      });
      if (!origin || !parsed) return;
      const page = remotePages.get(contents);
      if (parsed.kind === "rooms") {
        if (page) page.rooms(parsed.report);
        else receiveRoomsReport(origin, parsed.report);
      } else if (parsed.kind === "legacy-session") page?.select(parsed);
      else if (parsed.kind === "notify") noteRemoteNotification(origin, parsed.roomId);
      else if (parsed.kind === "toast") toaster.receive(origin, parsed);
      else if (parsed.kind === "toast-close") toaster.close(origin, parsed);
      else if (parsed.kind === "sidebar") requestHostSidebar(origin, contents);
      else if (parsed.kind === "agent") requestBringAgent(origin, contents, parsed);
      else if (openGate.takeOpen(origin, Date.now()))
        openRemoteRoom(
          origin,
          parsed.roomId,
          openGate.takeFocus(origin, parsed.roomId, Date.now()),
        );
    });
  });

  const permissionOk = (permission: string, origin: string | undefined, scope: PermissionScope) =>
    pagePermissionAllowed(permission, scope) &&
    Boolean(origin) &&
    originOf(origin!) === allowedOrigin;
  /** 别人的服务器只给通知、写剪贴板和全屏；读剪贴板这类不给 */
  const remotePermissions = new Set(["clipboard-sanitized-write", "notifications", "fullscreen"]);
  const remotePermissionOk = (permission: string, origin: string | undefined) => {
    const from = origin ? originOf(origin) : undefined;
    return (
      remotePermissions.has(permission) &&
      Boolean(from) &&
      remoteServers.some((server) => server.origin === from)
    );
  };

  // ---------- 别人的 Hive ----------
  const remoteFile = () => path.join(app.getPath("userData"), "remote-servers.json");
  let remoteServers: RemoteServer[] = [];
  /** 每个外部服务器一个窗口 */
  const remoteWindows = new Map<string, BrowserWindow>();
  /** 外部服务器窗口（含它弹出的窗口）的 webContents → 所属 origin */
  const remoteOrigins = new Map<number, string>();
  /** 本机页面还没准备好时先记下要它弹的「加入」对话框 */
  let pendingJoin: JoinRequest | undefined;
  let mainPageReady = false;

  /**
   * 窗口开着、但这次页面载入后还没汇报过房间的服务器（刷新中、停在登录页、老版本网页）：
   * 侧栏把它的房间当「旧的数」标出来。只在内存里，不存盘——存着的那份时间和房间还是上次汇报的
   */
  const silentRemote = new Set<string>();
  const remotePages = new WeakMap<WebContents, ReturnType<typeof remotePageSessions>>();
  const isRemoteOpen = (origin: string): boolean =>
    Boolean(remoteWindows.get(origin) && !remoteWindows.get(origin)!.isDestroyed());

  // ---------- 别人的房间嵌在主窗口里（见 remote-embed.ts） ----------
  type Embed = {
    origin: string;
    view: WebContentsView;
    /** 正显示的房间：对方页面地址里的（页面自己换了房间也跟着变） */
    roomId?: string;
    /** 上次发给对方页面的让位数据：没变就不再发 */
    sentHost?: string;
  };
  /** 每个服务器一个，主窗口里来回切换时只藏不销毁，切回来不用重新载入 */
  const embeds = new Map<string, Embed>();
  /** 主窗口右边现在显示的是哪个服务器；没有就是本机房间 */
  let shownOrigin: string | undefined;
  /** 本机页面报的那块的位置；本机页面没在显示别人的房间时没有 */
  let embedFrame: EmbedFrame | undefined;
  /**
   * 本机页面这次载入后说过它能在右边放别人的房间（报过位置、或要求显示过）。老版本网页不会说，
   * 「加入别人的房间」、菜单、链接这些就照旧开单独的窗口
   */
  let hostCanEmbed = false;
  let lastSidebarAt = 0;
  const legacySelection = (origin: string) => {
    const contents = remoteWindows.get(origin)?.webContents ?? embeds.get(origin)?.view.webContents;
    const page = contents && remotePages.get(contents);
    return page?.selection ? { legacySession: page.selection } : {};
  };
  /**
   * 本机页面这次载入后接着「带入我的 Agent」（见 preload 的 onBringAgent）：接着才告诉嵌着的对方页面交给桌面端，
   * 不然对方页面照旧弹它自己的对话框（老网页、刷新中）
   */
  let bringAgentListening = false;
  let lastBringAgentAt = 0;
  const embedOf = (contents: WebContents): Embed | undefined =>
    [...embeds.values()].find((embed) => embed.view.webContents === contents);

  const remoteViews = (): RemoteServerView[] =>
    remoteServers.map((server) => ({
      origin: server.origin,
      host: new URL(server.origin).host,
      url: server.url,
      lastOpenedAt: server.lastOpenedAt,
      open: isRemoteOpen(server.origin) || embeds.has(server.origin),
      // 一直带上：老版本桌面端不带这一项，网页把没有它的 open 当成窗口开着
      window: isRemoteOpen(server.origin),
      ...legacySelection(server.origin),
      ...(shownOrigin === server.origin
        ? {
            shown: true,
            ...(embeds.get(server.origin)?.roomId
              ? { shownRoom: embeds.get(server.origin)!.roomId }
              : {}),
          }
        : {}),
      ...(server.name ? { name: server.name } : {}),
      rooms: server.rooms ?? [],
      ...(server.reportedAt && !silentRemote.has(server.origin)
        ? { reportedAt: server.reportedAt }
        : {}),
      notify: server.notify !== false,
    }));

  /** 把服务器列表（含房间）推给本机页面 */
  const pushRemoteViews = (): void => {
    const contents = mainContents();
    if (contents && !contents.isDestroyed()) contents.send(IPC.remoteChanged, remoteViews());
  };

  function notifyRemoteChanged(): void {
    buildMenu();
    pushRemoteViews();
  }

  // ---------- 对方页面汇报的房间 ----------
  /** 每个服务器上一份汇报什么时候记的、还没记的那份、什么时候记 */
  const roomsReports = new Map<
    string,
    { last: number; pending?: RemoteRoomsReport; timer?: NodeJS.Timeout }
  >();
  const commitRoomsReport = (origin: string, report: RemoteRoomsReport): void => {
    // 房间没变（对方页面重新载入后又报了同一份）：只在内存里更新汇报时间，不写盘
    const unchanged = sameRoomsReport(
      remoteServers.find((server) => server.origin === origin),
      report,
    );
    remoteServers = applyRoomsReport(remoteServers, origin, report, new Date());
    if (!unchanged) saveRemoteServers(remoteFile(), remoteServers);
    // 这台服务器上有身份（对方页面报了房间）：本机 Hive 还不知道就补过去（人在对方页面上自己加入的）
    if (report.rooms.length > 0) void guestSyncSlot.sync?.noticed(origin).catch(() => undefined);
    silentRemote.delete(origin);
    pushRemoteViews();
  };
  /** 页面连着推几份（未读、@ 我接连到了）：第一份马上记，后面的等一小段再合成一份记，不刷屏 */
  function receiveRoomsReport(origin: string, report: RemoteRoomsReport): void {
    if (!remoteServers.some((server) => server.origin === origin)) return;
    const now = Date.now();
    const entry = roomsReports.get(origin) ?? { last: 0 };
    if (now - entry.last >= ROOMS_REPORT_MIN_GAP_MS) {
      // 事件循环繁忙时，上一份延迟汇报的定时器可能尚未执行，不能盖回已删除的会话。
      if (entry.timer) clearTimeout(entry.timer);
      delete entry.timer;
      delete entry.pending;
      entry.last = now;
      commitRoomsReport(origin, report);
    } else {
      entry.pending = report;
      entry.timer ??= setTimeout(
        () => {
          const current = roomsReports.get(origin);
          if (!current) return;
          delete current.timer;
          current.last = Date.now();
          if (current.pending) commitRoomsReport(origin, current.pending);
          delete current.pending;
        },
        ROOMS_REPORT_MIN_GAP_MS - (now - entry.last),
      );
    }
    roomsReports.set(origin, entry);
  }

  // ---------- 点通知打开房间：对方页面不可信，抢焦点要过闸 ----------
  const openGate = new RemoteOpenGate();
  /** 我们自己调的 focus / show / restore 不算「人把应用叫到前面」 */
  let programmaticFocusUntil = 0;
  const withProgrammaticFocus = (action: () => void): void => {
    programmaticFocusUntil = Date.now() + 300;
    action();
  };
  // 一开始当作「已经有焦点」：启动时主窗口拿到焦点不算人激活了应用，看到它失去全部焦点之后才算
  let appHadFocus = true;
  app.on("browser-window-blur", () => {
    // 过一会儿再看：另一个窗口可能紧接着拿到焦点
    setTimeout(() => {
      if (!BrowserWindow.getFocusedWindow()) appHadFocus = false;
    }, 0);
  });
  app.on("browser-window-focus", () => {
    const byUs = Date.now() < programmaticFocusUntil;
    // 从别的应用切回来（之前一个窗口都没有焦点）才算人激活了应用；在自己的几个窗口之间切换不算
    if (!byUs && !appHadFocus) openGate.noteUserActivation(Date.now());
    appHadFocus = true;
  });
  app.on("activate", () => openGate.noteUserActivation(Date.now()));
  // ---------- 替别人服务器的页面弹系统通知（见 remote-toast.ts） ----------
  /** 人正看着这台服务器的这个房间（见 viewingRemoteRoom） */
  const remoteViewing = (origin: string, roomId: string): boolean => {
    const window = remoteWindows.get(origin);
    const main = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    return viewingRemoteRoom(
      {
        ...(window && !window.isDestroyed()
          ? {
              window: {
                focused: window.isFocused(),
                roomId: roomOfUrl(origin, window.webContents.getURL()),
              },
            }
          : {}),
        ...(main
          ? {
              main: {
                focused: main.isFocused(),
                shownOrigin,
                embedRoomId: embeds.get(origin)?.roomId,
              },
            }
          : {}),
      },
      origin,
      roomId,
    );
  };
  const toaster = new RemoteToaster({
    server: (origin) => {
      const server = remoteServers.find((item) => item.origin === origin);
      if (!server) return undefined;
      return {
        ...(server.name ? { name: server.name } : {}),
        host: new URL(origin).host,
        roomIds: (server.rooms ?? []).map((room) => room.id),
        notify: server.notify !== false,
      };
    },
    viewing: remoteViewing,
    show: ({ title, body, waiting }, onClick) => {
      if (!Notification.isSupported()) return undefined;
      // Windows 上系统通知要和开始菜单快捷方式的 AppUserModelID 对上才弹得出来（见下面 noteBackground），要在真 Windows 上验
      const notification = new Notification({
        title,
        body,
        // 等你回答、要放行的：Windows / Linux 上一直留在屏幕上，直到人点掉（Mac 看系统设置里的通知样式）
        ...(waiting && process.platform !== "darwin" ? { timeoutType: "never" as const } : {}),
      });
      notification.on("click", onClick);
      notification.show();
      return { close: () => notification.close() };
    },
    // 人在系统通知上点的（不是对方页面说的）：直接打开那个房间、把窗口提到前面，不用过 RemoteOpenGate；
    // 带着那一条的（新版页面的 @ 我）再让页面跳过去
    open: (origin, roomId, target) => {
      openRemoteRoom(origin, roomId, true);
      if (target) jumpRemotePage(origin, { roomId, ...target });
    },
    now: () => Date.now(),
  });

  /**
   * 让开着的对方页面（单独的窗口优先，不然是嵌在主窗口里的那一页）跳到某一条。页面没开着、或者正整页重新载入，
   * 这一下就丢了，停在刚打开的房间里（和老版本页面一样）
   */
  function jumpRemotePage(origin: string, jump: RemoteJump): void {
    const script = remoteJumpScript(jump);
    if (!script) return;
    runRemotePageScript(origin, script);
  }

  /** 让开着的对方页面切到指定会话或打开全部/新建会话弹窗；同页切换不重载 */
  function selectRemoteSession(origin: string, target: RemoteSessionTarget): void {
    const script = remoteSessionScript(target);
    if (!script) return;
    runRemotePageScript(origin, script);
  }

  function runRemotePageScript(origin: string, script: string): void {
    const window = remoteWindows.get(origin);
    const contents =
      window && !window.isDestroyed() ? window.webContents : embeds.get(origin)?.view.webContents;
    if (!contents || contents.isDestroyed()) return;
    const run = () => {
      if (!contents.isDestroyed()) void contents.executeJavaScript(script).catch(() => undefined);
    };
    // 刚打开、正整页载入的（第一次打开、带交接码的地址）：等它载完再记，不然记在要被换掉的那一页上就丢了
    if (contents.isLoadingMainFrame()) {
      contents.once("did-finish-load", run);
      return;
    }
    run();
  }

  /** 页面报备「弹了这个房间的通知」：只认它汇报过的房间 */
  function noteRemoteNotification(origin: string, roomId: string): void {
    if (
      !remoteServers.some(
        (server) => server.origin === origin && server.rooms?.some((room) => room.id === roomId),
      )
    )
      return;
    openGate.noteNotification(origin, roomId, Date.now());
  }

  /**
   * 对方页面（单独的窗口，或嵌在主窗口里）共用的几件事：整页重新载入时标「还没汇报」、连不上时换成本地出错页
   * （「重试」「关闭」经改标题传回来）。close 是出错页上点了「关闭」；setTitle 只有单独的窗口有
   */
  function watchRemotePage(
    contents: WebContents,
    target: { origin: string; url: string },
    actions: { close: () => void; setTitle?: (title: string | undefined) => void },
  ): void {
    contents.once("destroyed", () => remotePages.get(contents)?.dispose());
    // 页面整个重新载入（刷新、换成出错页）：新页面还没汇报，之前记着的房间当旧的数标出来；同页切房间不算
    contents.on("did-navigate", () => {
      if (!remoteServers.some((server) => server.origin === target.origin)) return;
      remotePages.get(contents)?.dispose();
      remotePages.set(
        contents,
        remotePageSessions(
          (script) => contents.executeJavaScript(script),
          (report) => receiveRoomsReport(target.origin, report),
          pushRemoteViews,
        ),
      );
      const pending = roomsReports.get(target.origin);
      if (pending?.timer) clearTimeout(pending.timer);
      roomsReports.delete(target.origin);
      silentRemote.add(target.origin);
      pushRemoteViews();
    });
    /** 出错页上点「重试」要重新打开的地址 */
    let retryUrl = target.url;
    const showingError = () => contents.getURL().startsWith("data:");
    contents.on("page-title-updated", (event, title) => {
      event.preventDefault();
      // 出错页的按钮经改标题传回来；只认自己的出错页，对方的页面改成这样的标题不算
      const action = showingError() ? parseRemoteErrorAction(title) : undefined;
      if (action === "retry") void contents.loadURL(retryUrl).catch(() => undefined);
      else if (action === "close") actions.close();
      else actions.setTitle?.(showingError() ? undefined : title);
    });
    // 连不上：这一页里本来就没有能用的页面，换成本地的出错页（跟主题、能重试和关闭），不弹系统对话框
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3 || url.startsWith("data:")) return;
      retryUrl = retryTarget(target.origin, target.url, url);
      const html = remoteErrorHtml({
        lang,
        theme: splashTheme,
        host: new URL(target.origin).host,
        detail: `${description} (${code})`,
      });
      void contents
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
        .catch(() => undefined);
    });
  }

  /** 地址里的房间（# 后面那段）；没有、或不像房间号的没有 */
  const roomOfUrl = (origin: string, url: string): string | undefined => {
    try {
      return describeRoomLink({ origin, url }).roomId;
    } catch {
      return undefined;
    }
  };

  /** 主窗口在、网页说过能放别人的房间、没盖着加载画面：「打开别人的房间」放在主窗口右边 */
  const canEmbed = (): boolean => hostCanEmbed && Boolean(mainWindow && !mainWindow.isDestroyed());

  /**
   * 按本机页面报的位置摆好每个嵌着的页面：只有正显示的那个、本机页面的弹窗菜单没盖住那块、
   * 没盖着加载画面时才看得见。藏起来的那个原来有焦点的话，焦点还给本机页面
   */
  function layoutEmbeds(): void {
    const window = mainWindow;
    if (!window || window.isDestroyed()) return;
    const [width = 0, height = 0] = window.getContentSize();
    for (const embed of embeds.values()) {
      const contents = embed.view.webContents;
      const visible =
        embed.origin === shownOrigin &&
        embedFrame !== undefined &&
        !embedFrame.obscured &&
        !splash &&
        !contents.isDestroyed();
      if (visible)
        embed.view.setBounds(
          embedBounds(embedFrame!, window.webContents.getZoomFactor(), { width, height }),
        );
      if (embed.view.getVisible() === visible) continue;
      embed.view.setVisible(visible);
      if (!visible && !contents.isDestroyed() && contents.isFocused()) window.webContents.focus();
    }
    layoutCornerDock();
  }

  /** 把让位的几个数（左右让多少、左侧栏收没收、深浅色）发给嵌着的对方页面；没变就不发 */
  function sendEmbedHost(embed: Embed): void {
    const window = mainWindow;
    const contents = embed.view.webContents;
    if (!embedFrame || !window || window.isDestroyed() || contents.isDestroyed()) return;
    const detail = embedHostDetail({
      frame: embedFrame,
      mode: titlebar,
      fullscreen: window.isFullScreen(),
      hostZoom: window.webContents.getZoomFactor(),
      embedZoom: contents.getZoomFactor(),
      bringAgent: bringAgentListening,
    });
    const key = JSON.stringify(detail);
    if (embed.sentHost === key) return;
    embed.sentHost = key;
    embed.view.setBackgroundColor(SPLASH_BACKGROUND[detail.theme]);
    void contents.executeJavaScript(embedHostScript(detail)).catch(() => undefined);
  }

  /** 新建一个嵌在主窗口里的对方页面：和单独的窗口一样不给 preload、用 REMOTE_PARTITION，先藏着 */
  function createEmbed(target: { origin: string; url: string }): Embed | undefined {
    const window = mainWindow;
    if (!window || window.isDestroyed()) return undefined;
    const view = new WebContentsView({
      webPreferences: { ...popupPreferences, partition: REMOTE_PARTITION },
    });
    const contents = view.webContents;
    const id = contents.id;
    const embed: Embed = { origin: target.origin, view };
    const roomId = roomOfUrl(target.origin, target.url);
    if (roomId) embed.roomId = roomId;
    remoteOrigins.set(id, target.origin);
    embeds.set(target.origin, embed);
    view.setBackgroundColor(backgroundColor());
    view.setVisible(false);
    window.contentView.addChildView(view);
    // 右下角那一列要盖在对方页面上面，加载画面要一直在最上面
    if (cornerDock) window.contentView.addChildView(cornerDock);
    if (splash) window.contentView.addChildView(splash.view);
    const url = embedUrl(target.url, titlebar);
    watchRemotePage(
      contents,
      { origin: target.origin, url },
      {
        close: () => closeEmbed(target.origin),
      },
    );
    // 对方页面在自己里面换了房间（点了通知、链接）：侧栏跟着标当前房间
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      const next = roomOfUrl(target.origin, url);
      if (next === embed.roomId) return;
      if (next) embed.roomId = next;
      else delete embed.roomId;
      if (shownOrigin === target.origin) pushRemoteViews();
    });
    contents.on("did-navigate", (_event, url) => {
      const next = roomOfUrl(target.origin, url);
      if (next) embed.roomId = next;
    });
    // 每次载入后重新告诉页面让位多少（页面起来后自己读 window.__superhiveHost，晚到的听事件）
    contents.on("dom-ready", () => {
      delete embed.sentHost;
      sendEmbedHost(embed);
    });
    contents.once("destroyed", () => {
      remoteOrigins.delete(id);
      if (embeds.get(target.origin) !== embed) return;
      // 页面自己没了（不是我们收掉的）：一样从主窗口上拿下来，正显示着的话切回本机房间
      embeds.delete(target.origin);
      if (shownOrigin === target.origin) shownOrigin = undefined;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view);
      if (!isRemoteOpen(target.origin)) silentRemote.delete(target.origin);
      notifyRemoteChanged();
    });
    void contents.loadURL(url).catch(() => undefined);
    return embed;
  }

  /** 收掉嵌着的页面（忘掉服务器、改成单独的窗口、出错页上点了「关闭」）；正显示着的话切回本机房间 */
  function destroyEmbed(origin: string): void {
    const embed = embeds.get(origin);
    if (!embed) return;
    embeds.delete(origin);
    if (shownOrigin === origin) {
      shownOrigin = undefined;
      const contents = mainContents();
      if (embed.view.webContents.isFocused() && contents && !contents.isDestroyed())
        contents.focus();
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(embed.view);
    if (!embed.view.webContents.isDestroyed()) embed.view.webContents.close();
    if (!isRemoteOpen(origin)) silentRemote.delete(origin);
  }

  function closeEmbed(origin: string): void {
    destroyEmbed(origin);
    notifyRemoteChanged();
  }

  /**
   * 在主窗口右边显示这个服务器的页面（还没有就建一个），url 指的不是现在这一页就跳过去。
   * show=false 只在后台换房间，不切主窗口显示的内容；focus 时把焦点交给对方页面（人点了它的房间）
   */
  function showEmbed(
    target: { origin: string; url: string },
    options: { show: boolean; focus: boolean },
  ): void {
    let embed = embeds.get(target.origin);
    if (!embed || embed.view.webContents.isDestroyed()) {
      if (!options.show) return;
      embed = createEmbed(target);
      if (!embed) return;
    } else {
      const contents = embed.view.webContents;
      // 渲染进程崩了：重新载入
      if (contents.isCrashed()) contents.reload();
      else {
        const next = embedNavigateUrl(contents.getURL(), target.url, titlebar);
        if (next !== contents.getURL() && !sameRemotePage(next, contents.getURL()))
          void contents.loadURL(next).catch(() => undefined);
      }
      const roomId = roomOfUrl(target.origin, target.url);
      if (roomId) embed.roomId = roomId;
    }
    if (options.show) {
      shownOrigin = target.origin;
      layoutEmbeds();
      sendEmbedHost(embed);
      if (options.focus) embed.view.webContents.focus();
    }
    notifyRemoteChanged();
  }

  // ---------- 右下角那一列盖在别人的房间上面（见 corner-dock.ts） ----------
  /** 本机页面 window.open 的那一页，放在主窗口里透明的一块上；本机页面还没开、或已经收掉时没有 */
  let cornerDock: WebContentsView | undefined;
  /** 本机页面报的那一列的位置（它自己页面的 CSS 像素）；没有提示时没有 */
  let cornerDockRect: Rect | undefined;

  /** 本机页面开的那一页交给这里：放进主窗口、摆在对方页面上面，先藏着（之前开的那一页收掉） */
  function createCornerDock(contents: WebContents | undefined): WebContents {
    destroyCornerDock();
    const view = new WebContentsView(
      contents ? { webContents: contents } : { webPreferences: { ...popupPreferences } },
    );
    // 只画提示那几块，其余透明：露出下面的对方页面
    view.setBackgroundColor("#00000000");
    view.setVisible(false);
    cornerDock = view;
    const window = mainWindow;
    if (window && !window.isDestroyed()) {
      window.contentView.addChildView(view);
      if (splash) window.contentView.addChildView(splash.view);
    }
    view.webContents.once("destroyed", () => {
      if (cornerDock !== view) return;
      // 本机页面自己关掉了这一页
      cornerDock = undefined;
      cornerDockRect = undefined;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view);
    });
    layoutCornerDock();
    return view.webContents;
  }

  /** 收掉那一页（本机页面刷新、窗口关掉、退出）：新页面要用时自己再开 */
  function destroyCornerDock(): void {
    const view = cornerDock;
    cornerDock = undefined;
    cornerDockRect = undefined;
    if (!view) return;
    const contents = mainContents();
    if (!view.webContents.isDestroyed() && view.webContents.isFocused() && contents)
      contents.focus();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }

  /**
   * 照本机页面报的位置摆那一块：和对方页面同样的条件下（右边正放着别人的房间、本机弹窗没盖住、没盖着加载画面）、
   * 有提示时才看得见。藏起来时焦点在它里面的话还给本机页面
   */
  function layoutCornerDock(): void {
    const view = cornerDock;
    const window = mainWindow;
    if (!view || !window || window.isDestroyed() || view.webContents.isDestroyed()) return;
    const contents = view.webContents;
    const zoom = window.webContents.getZoomFactor();
    const [width = 0, height = 0] = window.getContentSize();
    const bounds = cornerDockRect ? dockBounds(cornerDockRect, zoom, { width, height }) : undefined;
    const visible = dockVisible({
      remoteShown: shownOrigin !== undefined,
      frameClear: embedFrame !== undefined && !embedFrame.obscured,
      splash: Boolean(splash),
      bounds,
    });
    if (visible && bounds) {
      // 和本机页面同样的缩放：本机页面报的是它的 CSS 像素，这一页里也按同样的像素排
      if (contents.getZoomFactor() !== zoom) contents.setZoomFactor(zoom);
      view.setBounds(bounds);
    }
    if (view.getVisible() === visible) return;
    view.setVisible(visible);
    if (!visible && contents.isFocused()) window.webContents.focus();
  }

  /** 主窗口右边切回本机房间：对方页面只藏起来，不销毁 */
  function showLocal(): void {
    if (shownOrigin === undefined) return;
    shownOrigin = undefined;
    layoutEmbeds();
    notifyRemoteChanged();
  }

  /** 本机页面开始 / 不再接「带入我的 Agent」：变了就重新告诉每个嵌着的对方页面 */
  function setBringAgentListening(on: boolean): void {
    if (bringAgentListening === on) return;
    bringAgentListening = on;
    for (const embed of embeds.values()) {
      delete embed.sentHost;
      sendEmbedHost(embed);
    }
  }

  /**
   * 嵌着的对方页面点了「带入我的 Agent」：本机页面弹出选本机 Agent 的面板。和「收起左侧栏」一样只认正显示着、
   * 有焦点的那一页，1 秒内连点只算一次；本机页面没接着时不管（对方页面这时也不该发）
   */
  function requestBringAgent(
    origin: string,
    contents: WebContents,
    { roomId, roomName, username, expiresAt }: BringAgentAsk,
  ): void {
    const embed = embeds.get(origin);
    if (!embed || embed.view.webContents !== contents || shownOrigin !== origin) return;
    if (!contents.isFocused() || !bringAgentListening) return;
    const now = Date.now();
    if (now - lastBringAgentAt < 1_000) return;
    lastBringAgentAt = now;
    const host = mainContents();
    if (!host || host.isDestroyed()) return;
    const serverName = remoteServers.find((server) => server.origin === origin)?.name;
    const request: BringAgentRequest = {
      roomId,
      ...(roomName ? { roomName } : {}),
      ...(username ? { username } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      origin,
      host: new URL(origin).host,
      ...(serverName ? { serverName } : {}),
    };
    host.send(IPC.bringAgentRequest, request);
  }

  /** 嵌着的对方页面顶栏上点了「收起左侧栏」：只认正显示着、有焦点的那一页，连点也只算一次 */
  function requestHostSidebar(origin: string, contents: WebContents): void {
    const embed = embeds.get(origin);
    if (!embed || embed.view.webContents !== contents || shownOrigin !== origin) return;
    if (!contents.isFocused()) return;
    const now = Date.now();
    if (now - lastSidebarAt < 250) return;
    lastSidebarAt = now;
    const host = mainContents();
    if (host && !host.isDestroyed()) host.send(IPC.remoteSidebarToggle);
  }

  /**
   * 点了系统通知、点了侧栏的房间：打开这个房间。focus=false（对方页面自己发的请求、没过闸）时只切房间，
   * 不把窗口提到前面，也不把主窗口右边换成它
   */
  function openRemoteRoom(origin: string, roomId: string, focus = true): void {
    if (!remoteServers.some((server) => server.origin === origin)) return;
    const url = `${origin}/#${roomId}`;
    const existing = remoteWindows.get(origin);
    if (existing && !existing.isDestroyed()) {
      if (focus) {
        openRemote({ origin, url });
        return;
      }
      remoteServers = upsertRemoteServer(remoteServers, { origin, url }, new Date());
      if (existing.webContents.getURL() !== url) void existing.loadURL(url).catch(() => undefined);
      pushRemoteViews();
      return;
    }
    if (!focus) {
      if (!embeds.has(origin)) return;
      remoteServers = upsertRemoteServer(remoteServers, { origin, url }, new Date());
      showEmbed({ origin, url }, { show: false, focus: false });
      return;
    }
    openRemote({ origin, url });
  }

  /**
   * 打开别人的服务器（加入别人的房间、菜单、链接、点了它的房间）：本机页面能放就放在主窗口右边，
   * 开着单独的窗口时切到那个窗口；url 带着邀请时跳过去
   */
  function openRemote(target: { origin: string; url: string }): void {
    if (allowedOrigin && target.origin === allowedOrigin) {
      // 其实是本机 Hive 的链接：直接在主窗口里打开
      showLocal();
      showMainWindow();
      void mainContents()
        ?.loadURL(target.url)
        .catch(() => undefined);
      return;
    }
    remoteServers = upsertRemoteServer(remoteServers, target, new Date());
    saveRemoteServers(remoteFile(), remoteServers);
    // 面板里刚加入、存了新的访客身份：主窗口里嵌着的那一页还拿着旧身份（或停在要邀请的那页），收掉重开
    const fresh = freshIdentity.delete(target.origin);
    if (fresh) destroyEmbed(target.origin);
    const existing = remoteWindows.get(target.origin);
    if (!(existing && !existing.isDestroyed()) && canEmbed()) {
      showMainWindow();
      showEmbed(target, { show: true, focus: true });
      return;
    }
    openRemoteWindow(target, { reload: fresh });
  }

  /**
   * 开着的对方页面重新载入到 url，好认新存进去的访客身份。只差 # 后面的同一页 loadURL 不会重新载入：
   * 先把地址换过去（隔离的脚本环境里换，对方页面拦不住）再 reload
   */
  function reloadWithIdentity(contents: WebContents, url: string): void {
    const sameDocument = contents.getURL().split("#")[0] === url.split("#")[0];
    if (!sameDocument) {
      void contents.loadURL(url).catch(() => undefined);
      return;
    }
    void contents
      .executeJavaScriptInIsolatedWorld(STORAGE_WORLD_ID, [
        { code: `history.replaceState(null, "", ${JSON.stringify(url)})` },
      ])
      .catch(() => undefined)
      .finally(() => {
        if (!contents.isDestroyed()) contents.reload();
      });
  }

  /** 在单独的窗口里打开（或切到已经开着的那个窗口）；主窗口里嵌着同一个服务器的话先收掉，一个服务器只开一页 */
  function openRemoteWindow(
    target: { origin: string; url: string },
    options: { reload?: boolean } = {},
  ): void {
    if (embeds.has(target.origin)) destroyEmbed(target.origin);
    const existing = remoteWindows.get(target.origin);
    if (existing && !existing.isDestroyed()) {
      withProgrammaticFocus(() => {
        if (existing.isMinimized()) existing.restore();
        existing.show();
        existing.focus();
      });
      // 刚换了访客身份：重新载入才认；已经在这个地址上（点了侧栏里正开着的房间、点了通知回到同一个房间）就不再导航一遍
      if (options.reload) reloadWithIdentity(existing.webContents, target.url);
      else if (
        target.url !== target.origin &&
        target.url !== `${target.origin}/` &&
        existing.webContents.getURL() !== target.url
      )
        void existing.loadURL(target.url).catch(() => undefined);
      notifyRemoteChanged();
      return;
    }
    const window = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: MIN_SIZE.width,
      minHeight: MIN_SIZE.height,
      title: remoteWindowTitle(target.origin),
      backgroundColor: backgroundColor(),
      autoHideMenuBar: process.platform !== "darwin",
      // 不给 preload：别人的页面拿不到终端、选文件这些本机能力
      webPreferences: { ...popupPreferences, partition: REMOTE_PARTITION },
    });
    const id = window.webContents.id;
    remoteOrigins.set(id, target.origin);
    remoteWindows.set(target.origin, window);
    watchRemotePage(window.webContents, target, {
      close: () => window.close(),
      setTitle: (title) => window.setTitle(remoteWindowTitle(target.origin, title)),
    });
    window.on("closed", () => {
      remoteOrigins.delete(id);
      if (remoteWindows.get(target.origin) === window) remoteWindows.delete(target.origin);
      // 关着的窗口不是「没汇报」，是「没开着」：侧栏按上次的房间和时间显示
      if (!embeds.has(target.origin)) silentRemote.delete(target.origin);
      notifyRemoteChanged();
    });
    void window.loadURL(target.url).catch(() => undefined);
    notifyRemoteChanged();
  }

  /** 忘掉一个服务器：关窗口（主窗口里嵌着的也收掉）、删列表、清掉这个地址下的访客凭证 */
  async function removeRemote(origin: string): Promise<void> {
    const window = remoteWindows.get(origin);
    if (window && !window.isDestroyed()) window.close();
    destroyEmbed(origin);
    remoteServers = remoteServers.filter((server) => server.origin !== origin);
    const pending = roomsReports.get(origin);
    if (pending?.timer) clearTimeout(pending.timer);
    roomsReports.delete(origin);
    openGate.forget(origin);
    toaster.forget(origin);
    silentRemote.delete(origin);
    saveRemoteServers(remoteFile(), remoteServers);
    await session
      .fromPartition(REMOTE_PARTITION)
      .clearStorageData({ origin })
      .catch(() => undefined);
    notifyRemoteChanged();
  }

  /** 让本机页面弹出「加入别人的房间」或「带 Agent 加入」 */
  function sendJoinRequest(request: JoinRequest): void {
    showMainWindow();
    const contents = mainContents();
    if (!mainPageReady || !contents || contents.isDestroyed()) {
      pendingJoin = request;
      return;
    }
    contents.send(IPC.joinRequest, request);
  }

  // ---------- 一个面板加入别人的房间（见 remote-join.ts） ----------
  /**
   * 读写对方页面存储用的看不见的页面（webContents id → origin）：不挂在任何窗口上，只打开对方的一个 JSON 接口；
   * 不许跳走、跳转、弹窗、下载（见 web-contents-created 和 will-download）
   */
  const storageProbes = new Map<number, string>();
  /** 刚存进新访客身份的服务器：开着的对方页面下次打开时重新载入，才认新身份 */
  const freshIdentity = new Set<string>();
  const STORAGE_PROBE_TIMEOUT_MS = 8_000;
  const JOIN_FETCH_TIMEOUT_MS = 10_000;

  function timeoutAfter<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /** 在对方 origin 下的一页里跑一段脚本（隔离的脚本环境，对方页面改不了 localStorage 这些）；出任何问题都回 undefined */
  async function inRemoteStoragePage(origin: string, script: string): Promise<unknown> {
    if (quitting) return undefined;
    const view = new WebContentsView({
      // javascript: false：对方回什么页面都不跑它的脚本（粘贴链接、链接唤起时还没点「加入」就会来这一趟）；
      // 主进程在隔离的脚本环境里跑的这一段不受影响
      webPreferences: { ...popupPreferences, partition: REMOTE_PARTITION, javascript: false },
    });
    const contents = view.webContents;
    const id = contents.id;
    storageProbes.set(id, origin);
    contents.setAudioMuted(true);
    try {
      await timeoutAfter(contents.loadURL(storagePageUrl(origin)), STORAGE_PROBE_TIMEOUT_MS);
      return await timeoutAfter(
        contents.executeJavaScriptInIsolatedWorld(STORAGE_WORLD_ID, [{ code: script }]),
        STORAGE_PROBE_TIMEOUT_MS,
      );
    } catch {
      return undefined;
    } finally {
      // 页面真的没了才从名单里拿掉：close() 到销毁之间它还活着，这时跳走、弹窗仍要按存储页拦
      if (contents.isDestroyed()) storageProbes.delete(id);
      else {
        contents.once("destroyed", () => storageProbes.delete(id));
        contents.close();
      }
    }
  }

  /** 对方服务器的请求走别人的服务器那个分区（代理设置一样），不跟着跳转，超时算连不上 */
  const remoteFetch: RemoteFetch = async (url, init = {}) => {
    const response = await session.fromPartition(REMOTE_PARTITION).fetch(url, {
      method: init.method ?? "GET",
      ...(init.headers ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: "error",
      // 和对方页面自己发的请求一样带上这个分区里的 cookie（对方前面有登录网关时要靠它）
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(JOIN_FETCH_TIMEOUT_MS),
    });
    return { status: response.status, json: () => response.json() as Promise<unknown> };
  };

  const joinDeps: RemoteJoinDeps = {
    fetch: remoteFetch,
    storage: {
      read: async (origin, keys) =>
        parseStoredValues(await inRemoteStoragePage(origin, readStorageScript(origin, keys)), keys),
      write: async (origin, entries) =>
        (await inRemoteStoragePage(origin, writeStorageScript(origin, entries))) === true,
    },
    isLocal: (origin) => Boolean(allowedOrigin && origin === allowedOrigin),
    serverName: (origin) => remoteServers.find((server) => server.origin === origin)?.name,
    onIdentityChanged: (origin) => freshIdentity.add(origin),
    deviceName: clientDeviceName(process.platform),
  };
  guestSyncSlot.sync = new GuestRoomsSync({
    servers: () => remoteServers,
    readIdentity: async (origin) => {
      const stored = await joinDeps.storage.read(origin, [GUEST_TOKEN_KEY, USERNAME_KEY]);
      const token = stored?.[GUEST_TOKEN_KEY];
      if (!token) return undefined;
      const username = stored?.[USERNAME_KEY];
      return { origin, token, ...(username ? { username } : {}) };
    },
    hive: localHiveRequest,
    forget: removeRemote,
  });

  ipcMain.handle(IPC.joinInspect, async (event, input: unknown) => {
    if (!trusted(event)) throw new Error("Forbidden");
    if (typeof input !== "string" || input.length > 4_096) return null;
    return (await inspectJoin(joinDeps, input)) ?? null;
  });
  ipcMain.handle(IPC.joinRun, async (event, input: unknown): Promise<JoinRunResult> => {
    if (!trusted(event)) throw new Error("Forbidden");
    const request = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const text = (value: unknown) =>
      typeof value === "string" && value.length <= 4_096 ? value : undefined;
    const url = text(request.url);
    if (!url) return { status: "failed", code: "FAILED" };
    const username = text(request.username);
    const agentName = text(request.agentName);
    const result = await runJoin(joinDeps, {
      url,
      ...(username !== undefined ? { username } : {}),
      ...(agentName !== undefined ? { agentName } : {}),
      ...(request.exactRoom === true ? { exactRoom: true } : {}),
    });
    // 加入了（换了或加了访客身份）：同步给本机 Hive，网页版侧栏也列出这个房间
    if (result.status === "joined" && result.identity.kind === "guest") {
      void guestSyncSlot.sync?.joined(new URL(result.openUrl).origin).catch(() => undefined);
    }
    return result;
  });

  /**
   * superhive:// 链接要加入别人的房间：交给本机页面弹出「加入别人的房间」面板，链接填好，人点「加入」才加入。
   * 页面弹不出来（老版本 Hive 的网页、停在首次填名字的页面、没有主窗口）就照旧先问要不要加入，再打开对方页面
   */
  async function offerJoin(target: { origin: string; url: string }): Promise<void> {
    if (allowedOrigin && target.origin === allowedOrigin) {
      openRemote(target);
      return;
    }
    showMainWindow();
    const outcome = await pagePrompts.ask({ kind: "join", url: target.url });
    if (!outcome.handled) await confirmRemote(target);
  }

  /**
   * 深链接来自浏览器或别的程序，先让人看清真实的服务器和房间再打开；取消什么都不做。
   * 在主窗口的网页里用确认弹窗问（应用刚启动、网页还没画好时排队，画好了再问）；
   * 网页里问不了（没有主窗口、加载画面停在出错页上、老版本 Hive 的网页）才弹系统对话框
   */
  async function confirmRemote(target: { origin: string; url: string }): Promise<void> {
    if (allowedOrigin && target.origin === allowedOrigin) {
      openRemote(target);
      return;
    }
    const info = describeRoomLink(target);
    showMainWindow();
    // 文案和系统对话框同一份；中英文各给一份，网页按自己的界面语言挑
    const textsFor = (language: Lang) => ({
      title: text(language, "joinConfirmMessage", {
        host: info.host,
        room: info.roomId ? `# ${info.roomId}` : text(language, "joinConfirmAnyRoom"),
      }),
      message: text(language, "joinConfirmDetail", {
        origin: info.origin,
        identity: text(language, info.hasInvite ? "joinConfirmGuest" : "joinConfirmReturning"),
      }),
      confirmLabel: text(language, "joinConfirm"),
      cancelLabel: text(language, "cancel"),
    });
    const outcome = await pagePrompts.ask({
      kind: "confirm",
      texts: { zh: textsFor("zh"), en: textsFor("en") },
    });
    const confirmed = outcome.handled
      ? outcome.result === "confirmed"
      : await confirmRemoteInDialog(info);
    if (confirmed) openRemote(target);
  }

  /** 网页里问不了时：系统对话框问要不要加入（没有主窗口时不挂在任何窗口上） */
  async function confirmRemoteInDialog(info: ReturnType<typeof describeRoomLink>) {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const options = {
      type: "question" as const,
      title: t("joinConfirmTitle"),
      message: t("joinConfirmMessage", {
        host: info.host,
        room: info.roomId ? `# ${info.roomId}` : t("joinConfirmAnyRoom"),
      }),
      detail: t("joinConfirmDetail", {
        origin: info.origin,
        identity: info.hasInvite ? t("joinConfirmGuest") : t("joinConfirmReturning"),
      }),
      buttons: [t("joinConfirm"), t("cancel")],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    };
    const { response } = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    return response === 0;
  }

  let appStarted = false;
  const queuedLinks: string[] = [];
  function handleDeepLink(raw: string): void {
    if (!appStarted) {
      queuedLinks.push(raw);
      return;
    }
    const link = parseDeepLink(raw);
    if (!link) return;
    if (link.kind === "open") void offerJoin(link);
    else {
      sendJoinRequest({
        kind: "agent",
        server: link.server,
        roomId: link.roomId,
        name: link.name,
        token: link.token,
      });
    }
  }
  // macOS 从浏览器点 superhive:// 链接走 open-url；要在 ready 之前就挂上
  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });

  ipcMain.handle(IPC.remoteList, (event) => {
    if (!trusted(event)) throw new Error("Forbidden");
    return remoteViews();
  });
  ipcMain.handle(
    IPC.remoteOpen,
    (event, input: unknown, jumpInput?: unknown, sessionInput?: unknown) => {
      if (!trusted(event)) throw new Error("Forbidden");
      const target = typeof input === "string" ? normalizeRemoteUrl(input) : undefined;
      if (!target) return false;
      openRemote(target);
      if (!(allowedOrigin && target.origin === allowedOrigin)) {
        // 点了别人房间里 @ 你的提示（本机页面弹的，本机 Hive 记着的房间先要了交接码）：打开以后让那一页跳到那一条
        const jump = parseRemoteJump(jumpInput);
        if (jump) jumpRemotePage(target.origin, jump);
        const session = parseRemoteSessionTarget(sessionInput);
        if (session) selectRemoteSession(target.origin, session);
      }
      return true;
    },
  );
  // 侧栏点了别人的房间（{origin, roomId}）或本机的房间（null）：主窗口右边换成它。
  // 那个服务器开着单独的窗口时照旧切到那个窗口，回答 "window"；放在主窗口里回答 "embedded"
  ipcMain.handle(IPC.remoteShow, (event, input: unknown) => {
    if (!trusted(event)) throw new Error("Forbidden");
    hostCanEmbed = true;
    if (input === null) {
      showLocal();
      return "local";
    }
    if (!input || typeof input !== "object") return false;
    const { origin, roomId, messageId, messageSeq, sessionId, sessionAction } = input as {
      origin?: unknown;
      roomId?: unknown;
      messageId?: unknown;
      messageSeq?: unknown;
      sessionId?: unknown;
      sessionAction?: unknown;
    };
    const server = remoteServers.find((item) => item.origin === origin);
    if (!server) return false;
    if (
      roomId !== undefined &&
      (typeof roomId !== "string" || !roomOfUrl(server.origin, `${server.origin}/#${roomId}`))
    )
      return false;
    const target = {
      origin: server.origin,
      url: typeof roomId === "string" ? `${server.origin}/#${roomId}` : server.url,
    };
    const existing = remoteWindows.get(server.origin);
    openRemote(target);
    // 点了别人房间里 @ 你的提示（本机页面弹的）：打开以后让那一页跳到那一条（老版本页面不认，停在房间里）
    const jump = parseRemoteJump({ roomId, messageId, messageSeq });
    if (jump) jumpRemotePage(server.origin, jump);
    const session = parseRemoteSessionTarget({ roomId, sessionId, sessionAction });
    if (session) selectRemoteSession(server.origin, session);
    return existing && !existing.isDestroyed() ? "window" : "embedded";
  });
  // 本机页面右边留给别人房间的那块挪了、被弹窗盖住了：照着摆（null：这块没了）
  ipcMain.on(IPC.remoteFrame, (event, input: unknown) => {
    if (!trusted(event)) return;
    const frame = parseEmbedFrame(input);
    if (frame === undefined) return;
    hostCanEmbed = true;
    embedFrame = frame ?? undefined;
    layoutEmbeds();
    for (const embed of embeds.values()) sendEmbedHost(embed);
  });
  // 点了本机页面自己弹的系统通知（@ 我、别人房间里 @ 我、任务提醒）：页面切到那个房间，这里把窗口提到前面
  ipcMain.on(IPC.windowShow, (event) => {
    if (!trusted(event)) return;
    showMainWindow();
  });
  // 右下角那一列在本机页面里的位置变了（来了、关了提示，窗口改了大小）：照着摆盖在对方页面上的那一块（null：没有提示）
  ipcMain.on(IPC.remoteDock, (event, input: unknown) => {
    if (!trusted(event)) return;
    const rect = parseDockRect(input);
    if (rect === undefined) return;
    cornerDockRect = rect ?? undefined;
    layoutCornerDock();
  });
  // 右键「在新窗口打开」
  ipcMain.handle(IPC.remoteOpenWindow, (event, input: unknown) => {
    if (!trusted(event)) throw new Error("Forbidden");
    const target = typeof input === "string" ? normalizeRemoteUrl(input) : undefined;
    if (!target || (allowedOrigin && target.origin === allowedOrigin)) return false;
    remoteServers = upsertRemoteServer(remoteServers, target, new Date());
    saveRemoteServers(remoteFile(), remoteServers);
    openRemoteWindow(target);
    return true;
  });
  // 侧栏菜单里打开、关掉这台服务器的系统通知；关掉时它弹着的一起收掉
  ipcMain.handle(IPC.remoteNotify, (event, origin: unknown, on: unknown) => {
    if (!trusted(event)) throw new Error("Forbidden");
    if (typeof origin !== "string" || typeof on !== "boolean") return false;
    if (!remoteServers.some((server) => server.origin === origin)) return false;
    const next = setRemoteNotify(remoteServers, origin, on);
    if (next !== remoteServers) {
      remoteServers = next;
      saveRemoteServers(remoteFile(), remoteServers);
      if (!on) toaster.forget(origin);
      pushRemoteViews();
    }
    return true;
  });
  ipcMain.handle(IPC.remoteRemove, async (event, origin: unknown) => {
    if (!trusted(event)) throw new Error("Forbidden");
    if (typeof origin !== "string" || !remoteServers.some((server) => server.origin === origin))
      return false;
    await removeRemote(origin);
    return true;
  });

  // ---------- 窗口 ----------
  const windowStateFile = () => path.join(app.getPath("userData"), "window-state.json");
  const backgroundColor = () => SPLASH_BACKGROUND[prefersDark() ? "dark" : "light"];
  const variant = splashVariant(process.env);
  const logFile = () => path.join(dataDir, "server.log");

  // ---------- 启动加载画面 ----------
  /** 把加载层铺满窗口内容区；窗口改大小、进出全屏时跟着变 */
  const fitSplash = () => {
    if (!splash || !mainWindow || mainWindow.isDestroyed()) return;
    const [width = 0, height = 0] = mainWindow.getContentSize();
    splash.view.setBounds({ x: 0, y: 0, width, height });
  };

  function renderSplash(model: Parameters<typeof splashUpdateScript>[0]): void {
    const contents = splash?.view.webContents;
    if (contents && !contents.isDestroyed())
      void contents.executeJavaScript(splashUpdateScript(model)).catch(() => undefined);
  }

  function removeSplash(): void {
    clearTimeout(readyFallback);
    const current = splash;
    splash = undefined;
    if (!current) return;
    current.controller.dispose();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.contentView.removeChildView(current.view);
      mainWindow.off("resize", fitSplash);
      layoutEmbeds();
      // 加载层拿掉后焦点交还网页，键盘直接能用
      mainWindow.webContents.focus();
    }
    if (!current.view.webContents.isDestroyed()) current.view.webContents.close();
  }

  /** 在主窗口上盖一层加载动画（已经盖着就从头再来）。窗口要等这一层画出第一帧再显示，不闪白 */
  function showSplash(window: BrowserWindow, phase: SplashPhase): void {
    // 盖上加载画面后网页会重新载入（重试、连上接替的 Hive）：要问的先排队，等新页面画好
    pagePrompts.reset();
    if (splash) {
      splash.controller.restart(phase);
      renderSplash(splash.controller.model());
      return;
    }
    const view = new WebContentsView({ webPreferences: { ...popupPreferences } });
    // 退场时页面底色渐变成透明，露出下面已经画好的主界面
    view.setBackgroundColor("#00000000");
    const controller = new SplashController({
      lang,
      render: renderSplash,
      done: removeSplash,
    });
    controller.restart(phase);
    splash = { view, controller };
    window.contentView.addChildView(view);
    fitSplash();
    window.on("resize", fitSplash);
    layoutEmbeds();
    // 按钮经改标题告诉主进程：页面本身没有任何 IPC 能力
    view.webContents.on("page-title-updated", (event, title) => {
      event.preventDefault();
      const action = parseSplashAction(title);
      if (action === "retry") void boot();
      else if (action === "logs") void shell.openPath(dataDir);
      else if (action === "quit") app.quit();
    });
    view.webContents.once("did-finish-load", () => {
      // 载入期间状态可能已经变了（比如很快就出错）：按当前状态再画一次
      if (splash?.view === view) renderSplash(controller.model());
      // 登录后自动打开的：在后台起 Hive，不弹窗口（出错时 failSplash 照样把窗口亮出来）
      if (!window.isDestroyed() && !window.isVisible() && !startHidden) window.show();
    });
    const html = splashHtml({ lang, theme: splashTheme, variant, initial: controller.model() });
    void view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  }

  function failSplash(window: BrowserWindow, detail: string, title?: string): void {
    startHidden = false;
    if (!splash) showSplash(window, "starting");
    splash!.controller.fail(detail, text(lang, "splashLog", { log: logFile() }), title);
    // 网页被出错画面盖住了：要问的退回系统对话框，不一直挂着
    pagePrompts.fail();
    // 登录后在后台打开的还没放回 Dock：窗口亮出来时一起放，菜单栏才是 SuperHive 的
    showInDock();
    if (!window.isVisible()) window.show();
  }

  /** 主窗口：一打开就按上次的位置大小显示加载动画，本机 Hive 好了再在下面加载网页 */
  function createMainWindow(): BrowserWindow {
    const saved = loadWindowState(windowStateFile());
    const bounds = restoreBounds(
      saved,
      screen.getAllDisplays().map((display) => display.workArea),
    );
    const window = new BrowserWindow({
      ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
      width: bounds.width ?? 1280,
      height: bounds.height ?? 820,
      minWidth: MIN_SIZE.width,
      minHeight: MIN_SIZE.height,
      show: false,
      title: "SuperHive",
      backgroundColor: backgroundColor(),
      ...titlebarWindowOptions(titlebar, currentAppearance()),
      webPreferences: {
        preload: path.join(appRoot, "preload.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        spellcheck: false,
        additionalArguments: [`${TITLEBAR_ARG_PREFIX}${titlebar}`],
      },
    });
    if (bounds.maximized) window.maximize();
    const contentsId = window.webContents.id;
    trustedIds.add(contentsId);

    let saveTimer: NodeJS.Timeout | undefined;
    const persist = () => {
      if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
      const normal = window.getNormalBounds();
      saveWindowState(windowStateFile(), { ...normal, maximized: window.isMaximized() });
    };
    const schedulePersist = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(persist, 400);
    };
    window.on("resize", schedulePersist);
    window.on("move", schedulePersist);
    window.on("maximize", schedulePersist);
    window.on("unmaximize", schedulePersist);

    // 全屏时 macOS 的红黄绿按钮会藏起来，网页把给它们让出的位置收回；刷新后也要重新告诉页面
    const sendFullscreen = () => {
      if (!window.isDestroyed())
        window.webContents.send(IPC.windowFullscreen, window.isFullScreen());
    };
    window.on("enter-full-screen", sendFullscreen);
    window.on("leave-full-screen", sendFullscreen);
    // 嵌着的别人的房间：窗口改大小时马上跟着变（不等网页重新报位置）；进出全屏时红黄绿按钮让的位置跟着变
    window.on("resize", layoutEmbeds);
    const resendEmbedHost = () => {
      for (const embed of embeds.values()) sendEmbedHost(embed);
    };
    window.on("enter-full-screen", resendEmbedHost);
    window.on("leave-full-screen", resendEmbedHost);
    window.on("closed", () => {
      for (const origin of [...embeds.keys()]) destroyEmbed(origin);
      destroyCornerDock();
      shownOrigin = undefined;
      embedFrame = undefined;
    });
    window.webContents.on("dom-ready", sendFullscreen);
    // Windows 注销、关机：不拦着，照常停掉 Hive 退出
    window.on("query-session-end", () => markSystemQuit());
    window.on("session-end", () => {
      quitting = true;
      systemQuit();
    });
    // Windows / Linux：失焦时按钮图标变淡，和系统其他窗口一致
    if (titlebar === "overlay") {
      window.on("focus", () => applyAppearance(window));
      window.on("blur", () => applyAppearance(window));
    }

    // 刷新或渲染进程崩溃：终端先留着，新页面在宽限期内接回去（回放最近的输出），没接回的才结束；
    // 窗口销毁时全部结束
    window.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        terminals.detachOwner(contentsId);
        mainPageReady = false;
        // 新页面接不接「带入我的 Agent」等它自己说；在那之前对方页面照旧弹自己的对话框
        setBringAgentListening(false);
        // 新页面还没说能不能放别人的房间、也还没留出位置：嵌着的都先藏起来（不销毁），右边回到本机房间
        hostCanEmbed = false;
        embedFrame = undefined;
        // 旧页面开的右下角那一页不会跟着它没掉：收掉，新页面要用时自己再开
        destroyCornerDock();
        if (shownOrigin !== undefined) {
          shownOrigin = undefined;
          layoutEmbeds();
        }
        // 问到一半的等新页面画好再问一遍
        pagePrompts.reset();
      }
    });
    window.webContents.on("render-process-gone", () => {
      terminals.detachOwner(contentsId);
      // 页面没了、要等人重新载入：要问的退回系统对话框
      pagePrompts.fail();
      // 也没人接「带入我的 Agent」了：对方页面先弹它自己的对话框，不然点了没反应（rd-mini-claude review）
      setBringAgentListening(false);
    });
    window.webContents.on("destroyed", () => {
      terminals.disposeOwner(contentsId);
      trustedIds.delete(contentsId);
      pagePrompts.windowGone();
    });

    window.on("close", (event) => {
      persist();
      // 关窗口不退出，Hive 留在后台：macOS 点 Dock 图标再打开；Windows / Linux 缩到托盘，点托盘图标再打开
      if (!quitting) {
        event.preventDefault();
        window.hide();
        noteBackground();
        return;
      }
      // 真要关了：嵌在上面的对方页面、右下角那一页先收掉（和退出时一样，不让它们跟着窗口一起销毁）
      for (const origin of [...embeds.keys()]) destroyEmbed(origin);
      destroyCornerDock();
    });
    // 网页载入完一般很快就会说「画好了」；老版本网页没有这个接口，等一会儿也收起加载画面
    window.webContents.on("did-finish-load", () => {
      clearTimeout(readyFallback);
      readyFallback = setTimeout(() => {
        splash?.controller.ready();
        // 老网页不说「画好了」也不接请求：到点后要问的退回系统对话框
        pagePrompts.ready();
      }, READY_FALLBACK_MS);
    });
    window.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      // -3 是被新的导航顶掉（比如重试时重新加载），不算出错
      if (!isMainFrame || code === -3 || !allowedOrigin || originOf(url) !== allowedOrigin) return;
      failSplash(window, text(lang, "pageFailed", { reason: `${description} (${code})` }));
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      if (splash && !splash.controller.isFinished)
        failSplash(window, text(lang, "pageFailed", { reason: details.reason }));
    });
    return window;
  }

  function showMainWindow(): void {
    if (quitting) return;
    const window = mainWindow;
    if (!window || window.isDestroyed()) return;
    startHidden = false;
    showInDock();
    withProgrammaticFocus(() => {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    });
  }

  // ---------- 连接本机 Hive ----------
  const fork: ForkServer = (entry, env, cwd) =>
    new Promise((resolve, reject) => {
      const child = utilityProcess.fork(entry, [], {
        env,
        cwd,
        stdio: "pipe",
        serviceName: "SuperHive Server",
      });
      const onExit = (code: number) => reject(new Error(`Server exited (code ${code})`));
      child.once("exit", onExit);
      child.once("spawn", () => {
        child.removeListener("exit", onExit);
        resolve({
          pid: child.pid,
          kill: () => child.kill(),
          on: (_event, listener) => child.on("exit", listener),
          stdout: child.stdout,
          stderr: child.stderr,
        });
      });
    });

  // ---------- 局域网访问 ----------
  const lanFile = () => path.join(app.getPath("userData"), "lan-access.json");
  /** 存下来的选择；没存过时第一次起 Server 前按开启存下（resolveLanSetting） */
  let lanEnabled: boolean | undefined;
  let lanRestarting = false;
  /** 设置里的「对外访问地址」（public-url.json），起 Server 时作为 HIVE_PUBLIC_URL 传入 */
  const publicUrlFile = () => path.join(app.getPath("userData"), "public-url.json");
  let publicUrlSetting: string | undefined;
  /** 正在被换掉的 Server：它退出不算「Server 停了」 */
  let replacing: OwnedServer | undefined;
  /** 正在把连着的别人起的 Server 换成自带的（见 takeOverExternal）：期间它退了也不算「Server 停了」 */
  let takingOver = false;
  const lanState = (): LanAccessState => ({
    enabled: lanEnabled === true,
    managed: owned !== undefined || lanRestarting,
    restarting: lanRestarting,
    ...(publicUrlSetting ? { publicUrl: publicUrlSetting } : {}),
  });
  function pushLan(): void {
    const contents = mainContents();
    if (contents && !contents.isDestroyed()) contents.send(IPC.lanChanged, lanState());
  }

  /** 正在起的自带 Server（接管别人起的到一半、刚开机）：退出应用时等它起完再停，别留下没人管的 */
  let startingOwned: Promise<OwnedServer> | undefined;
  async function launchOwned(port: number, host?: string): Promise<OwnedServer> {
    if (quitting) throw new Error("SuperHive is quitting");
    secretDataDir = dataDir;
    const starting = startServer({
      fork,
      serverEntry: path.join(superhiveRoot, "dist", "server", "index.js"),
      staticDir: path.join(superhiveRoot, "web"),
      dataDir,
      port,
      // 接管别人起的 Server 时沿用它听的地址（局域网设备不用换地址）
      host: host ?? hostFor(lanEnabled === true),
      publicUrl: publicUrlSetting,
      env: {
        ...process.env,
        ...bundledRuntimeEnv(
          bundledRuntime({
            isPackaged: app.isPackaged,
            resourcesPath: process.resourcesPath,
            appRoot,
            userData: app.getPath("userData"),
            platform: process.platform,
          }),
          process.env,
          process.platform,
        ),
      },
      agentCli: agentCliCommand(),
      launcher: `SuperHive Desktop ${app.getVersion()}`,
      home: homedir(),
      packaged: app.isPackaged,
    });
    startingOwned = starting;
    let server: OwnedServer;
    try {
      server = await starting;
    } finally {
      if (startingOwned === starting) startingOwned = undefined;
    }
    owned = server;
    refreshTray();
    void server.exited.then((code) => {
      if (owned === server) owned = undefined;
      refreshTray();
      if (quitting || replacing === server) return;
      // 被终端里的 hive restart / update 换掉了就连回去；被 hive stop 停掉或者崩溃才盖出错画面
      handleServerGone({ pid: server.state.pid, instanceId: server.state.instanceId, code });
    });
    return server;
  }

  /**
   * 换监听地址：交接方式重启（本机 Agent 和正在跑的任务不断），端口不变，网页地址也不变，
   * 页面自己重连。起不来时盖出错画面，可以重试。
   */
  async function relaunchOwned(): Promise<void> {
    const server = owned;
    if (!server) return;
    lanRestarting = true;
    replacing = server;
    pushLan();
    // 换代期间拿着启动锁：终端里同时跑的 hive start 不会趁空档另起一个，会等新的起好连上它
    const lock = await acquireStartLock({
      dataDir,
      by: `SuperHive Desktop ${app.getVersion()}`,
      alive: processExists,
    }).catch(() => undefined);
    try {
      await server.stop({ handover: true });
      await launchOwned(Number(new URL(server.origin).port));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (mainWindow && !mainWindow.isDestroyed()) {
        failSplash(mainWindow, reason);
        showMainWindow();
      }
    } finally {
      lock?.release();
      replacing = undefined;
      lanRestarting = false;
      pushLan();
    }
  }

  async function connect(onPhase: (phase: SplashPhase) => void): Promise<string> {
    serverInfo = undefined;
    // 和 hive start 共用启动锁：两边同时启动时后到的一方等前一个起好再连，不另起一个用同一份数据
    const found = await connectOrStart({
      dataDir,
      preferredPort: PREFERRED_PORT,
      by: `SuperHive Desktop ${app.getVersion()}`,
      // 端口归仓库里的 pnpm dev 管、它正在换代：等它起来再连，不趁空档自己起一个占走端口
      onDevWait: (marker) => {
        console.log(
          `[superhive-desktop] Port ${PREFERRED_PORT} belongs to the development Hive (pnpm dev${marker.repo ? ` in ${marker.repo}` : ""}, ${marker.state ?? "unknown"}); waiting for it instead of starting our own.`,
        );
        onPhase("waitingDev");
      },
      onWaitOther: (owner) => {
        console.log(
          `[superhive-desktop] ${owner?.by || "Another program"}${owner ? ` (pid ${owner.pid})` : ""} is starting the Hive for ${dataDir}; waiting to connect to it instead of starting another.`,
        );
        onPhase("connecting");
      },
      onStarting: (devFallback) => {
        if (devFallback)
          console.warn(
            `[superhive-desktop] The development Hive on port ${devFallback.port} did not come up within ${Math.round(devFallback.waitedMs / 1000)}s (${devFallback.state ?? "unknown"}); starting the built-in Hive instead, leaving port ${devFallback.port} to pnpm dev.`,
          );
        onPhase("starting");
        lanEnabled ??= resolveLanSetting(lanFile());
        publicUrlSetting ??= loadPublicUrlSetting(publicUrlFile());
      },
      start: (port) => launchOwned(port),
    });
    if (found.kind === "existing") {
      if (found.state?.dataDir) secretDataDir = found.state.dataDir;
      else if (found.source === "dev") {
        if (found.dev?.dataDir) secretDataDir = found.dev.dataDir;
        else setDevSecretDir(found.dev?.repo);
      } else secretDataDir = dataDir;
      onPhase("connecting");
      console.log(`[superhive-desktop] ${t("connectedExisting", { origin: found.origin })}`);
      serverInfo = {
        kind: "connected",
        origin: found.origin,
        via: found.source,
        appVersion: app.getVersion(),
        dataDir,
        ...(found.dev?.repo ? { repo: displayPath(found.dev.repo, homedir()) } : {}),
      };
      if (found.state) watchExternal(found.state);
      return found.origin;
    }
    serverInfo = {
      kind: "owned",
      dataDir: displayPath(dataDir, homedir()),
      port: found.port,
      appVersion: app.getVersion(),
      ...(found.devFallback
        ? {
            devFallback: {
              port: found.devFallback.port,
              waitedMs: found.devFallback.waitedMs,
              ...(found.devFallback.repo
                ? { repo: displayPath(found.devFallback.repo, homedir()) }
                : {}),
            },
          }
        : {}),
    };
    return found.origin;
  }

  /**
   * 连的是别人起的 Hive（hive start / hive restart 起的，server.json 里有 pid）：它的进程没了也要知道，
   * 不然被 hive stop 停掉后窗口一直停在「连接已中断」，没有重试。换代重启时照样先等接替的
   */
  let externalTimer: NodeJS.Timeout | undefined;
  function watchExternal(state: ServiceState): void {
    clearInterval(externalTimer);
    externalTimer = setInterval(() => {
      if (processExists(state.pid)) return;
      clearInterval(externalTimer);
      externalTimer = undefined;
      if (quitting || booting || owned || takingOver) return;
      handleServerGone({ pid: state.pid, instanceId: state.instanceId });
    }, EXTERNAL_WATCH_MS);
    externalTimer.unref();
  }

  /** 问连着的 Server 的 /health：没回话是 undefined（版本不知道，不拿它当理由；支不支持交接也不知道） */
  async function fetchHealth(
    origin: string,
  ): Promise<{ version?: string; handover: boolean } | undefined> {
    try {
      const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return readServerHealth(await response.json());
    } catch {
      // 没回话
    }
    return undefined;
  }

  /**
   * 连着的 Hive 的版本：托盘里写「Hive 0.9.1 比客户端旧」、给「更新 Hive…」用（托盘是客户端自己画的，
   * 老版本 Server 发的网页里没有版本偏差提示）。每换一次连着的 Server 查一次
   */
  let serverVersion: { info: ServerInfo; version?: string | undefined } | undefined;
  let serverVersionAsked: ServerInfo | undefined;
  function noteServerVersion(info: ServerInfo, version: string | undefined): void {
    if (serverVersion?.info === info && serverVersion.version === version) return;
    serverVersion = { info, version };
    if (serverInfo === info) refreshTray();
  }
  function serverBehind(): { server: string; app: string } | undefined {
    const info = serverInfo;
    // 开发版 Hive（pnpm dev）由开发环境管，客户端不提示更新它
    if (info?.kind !== "connected" || info.via === "dev") return undefined;
    if (serverVersion?.info !== info) {
      if (serverVersionAsked !== info) {
        serverVersionAsked = info;
        void fetchHealth(info.origin).then((health) => noteServerVersion(info, health?.version));
      }
      return undefined;
    }
    const version = serverVersion.version;
    const appVersion = app.getVersion();
    if (!isValidVersion(version) || !isValidVersion(appVersion)) return undefined;
    if (compareVersions(version, appVersion) >= 0) return undefined;
    return { server: version, app: appVersion };
  }

  /**
   * 托盘里点「更新 Hive…」：能换成自带的就先问（说清换完 Hive 归客户端管），同意了就换、同时打开登录后自动打开
   * （同网页里默认勾着的）；换不了就说为什么、给终端里的命令。网页问不了时走系统对话框
   */
  async function updateHiveFromTray(): Promise<void> {
    const info = await serverInfoNow();
    if (!info || info.kind !== "connected" || !info.takeover) {
      refreshTray();
      return;
    }
    showMainWindow();
    const takeover = info.takeover;
    if (!takeover.ok) {
      const input = {
        reason: takeover.reason,
        cliAutostart: info.cliAutostart === true,
        dataDir: isolated ? dataDir : undefined,
      };
      tellMessage("updateHiveFailedTitle", (language) => updateHiveBlockedText(language, input));
      return;
    }
    const loginItem = autostartSupported();
    const texts = {
      server: serverVersion?.info === serverInfo ? serverVersion?.version : undefined,
      app: app.getVersion(),
      handover: takeover.handover,
      cliAutostart: takeover.cliAutostart === true,
      loginItem,
    };
    const ok = await askConfirm((language) => updateHiveConfirmTexts(language, texts));
    if (!ok) return;
    try {
      await takeOverExternal({ autostart: loginItem });
    } catch (error) {
      const reason = reasonOf(error);
      tellMessage("updateHiveFailedTitle", (language) =>
        text(language, "updateHiveFailed", { reason }),
      );
    }
  }

  /**
   * 网页问的 Server 信息。连着别人起的时顺手问它两件事（/health 的版本和支不支持交接、本机 Agent 数），
   * 算出能不能就地换成自带的（见 version-skew.ts）；Server 没回话就按不知道算，网页那边另有版本比较把关
   */
  async function serverInfoNow(): Promise<ServerInfo | null> {
    const info = serverInfo;
    if (!info || info.kind !== "connected") return (info ?? null) as ServerInfo | null;
    const health = await fetchHealth(info.origin);
    noteServerVersion(info, health?.version);
    const localAgents = await localHive("/api/local/agents").then(
      countLocalAgents,
      () => undefined,
    );
    const cliAutostart = cliAutostartOn();
    const state = readState(statePathFor(dataDir));
    const takeover = takeoverView({
      state,
      dev: info.via === "dev",
      appVersion: app.getVersion(),
      serverVersion: health?.version,
      preferredPort: PREFERRED_PORT,
      handover: health?.handover,
      localAgents,
      cliAutostart,
      loginItem: autostartSupported(),
      // 自启关掉了、服务还在跑（这次开机时拉起的）也一样：看的是进程在不在服务里
      systemdStopsAgents: state
        ? systemdStopsAgents({ ...cliInput(), pid: state.pid }, readTextFile)
        : false,
    });
    console.log(
      `[superhive-desktop] Connected Hive${health?.version ? ` ${health.version}` : ""} vs desktop ${app.getVersion()}: takeover ${takeover.ok ? "available" : `not offered (${takeover.reason})`}${cliAutostart ? ", hive autostart is on" : ""}.`,
    );
    return { ...info, takeover, ...(cliAutostart ? { cliAutostart: true } : {}) };
  }

  /**
   * 客户端升级后把 Server 拉齐（#51）：连着的 Server 比客户端旧、启动配置是默认的，就换成桌面端自带的——
   * 拿启动锁，请旧 Server 交接退出（本机 Agent 不下线），在它原来的端口和地址上起自带的，网页换成新 Server 的
   * （编排在 takeover.ts）。中途出错：旧 Server 已经停了就盖出错画面（重试会起自带的）；还没动它就只把原因报给网页。
   *
   * 换完以后 Hive 归桌面端管（退出桌面端会停）。request.autostart：同时打开「登录后自动打开」；终端的
   * hive autostart 开着时必须带上（换完把它关掉），不然下次登录又会拉起旧版
   */
  async function takeOverExternal(request: TakeoverRequest): Promise<ServerInfo> {
    const cliOn = cliAutostartOn();
    const login = autostartSupported();
    if (cliOn && !(request.autostart && login)) throw new Error(t("takeoverCliAutostart"));
    const info = serverInfo;
    try {
      const { server, port } = await takeOver<OwnedServer>({
        connected: info?.kind === "connected" ? info : undefined,
        busy: () => Boolean(owned || takingOver || booting),
        readState: () => readState(statePathFor(dataDir)),
        alive: processExists,
        appVersion: app.getVersion(),
        preferredPort: PREFERRED_PORT,
        acquireLock: () =>
          acquireStartLock({
            dataDir,
            by: `SuperHive Desktop ${app.getVersion()}`,
            alive: processExists,
            waitMs: 0,
          }),
        stopExternal: (state) => stopExternalServer({ state, fetch, alive: processExists }),
        launch: (port, host) => launchOwned(port, host),
        begin: () => {
          takingOver = true;
          clearInterval(externalTimer);
          externalTimer = undefined;
          // 换 Server 期间「允许局域网访问」的开关不给人改
          lanRestarting = true;
          pushLan();
        },
        syncLan: (enabled) => {
          lanEnabled ??= resolveLanSetting(lanFile());
          publicUrlSetting ??= loadPublicUrlSetting(publicUrlFile());
          if (lanEnabled !== enabled) {
            lanEnabled = enabled;
            saveLanSetting(lanFile(), lanEnabled);
          }
        },
        end: ({ stopped, still }) => {
          lanRestarting = false;
          takingOver = false;
          // 旧 Server 还在（没等到它退出、被别的程序换了）：接着盯它的进程，被 hive stop 停掉时窗口才知道
          if (!stopped && !owned && !quitting && still) watchExternal(still);
          pushLan();
        },
      });
      serverInfo = {
        kind: "owned",
        dataDir: displayPath(dataDir, homedir()),
        port,
        appVersion: app.getVersion(),
      };
      // Hive 现在归桌面端管：登录后由桌面端拉起，终端那个关掉（一台电脑只留一个入口）
      if (request.autostart && login) switchAutostartToDesktop(cliOn);
      refreshTray();
      // 起新 Server 的这几秒里人退出了应用：退出流程会停掉刚起的这个，不用再换页面
      if (quitting) return serverInfo;
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createMainWindow();
      mainWindow = window;
      showSplash(window, "connecting");
      openHive(window, server.origin);
      return serverInfo;
    } catch (error) {
      const known = error instanceof TakeoverError;
      const reason = known ? t(error.key, error.params) : String(error);
      if (known && error.stopped && mainWindow && !mainWindow.isDestroyed()) {
        failSplash(mainWindow, reason);
        showMainWindow();
      }
      throw new Error(reason);
    }
  }

  /** 正在等哪个退出的 Server 的接替者：重试、再次退出时作废旧的等待 */
  let goneWatch = 0;
  /**
   * 窗口里的 Hive 退了。code：自己起的有退出码；连的是别人起的就没有（只知道进程没了）
   */
  function handleServerGone(gone: { pid: number; instanceId: string; code?: number }): void {
    const watch = ++goneWatch;
    const { code } = gone;
    console.warn(
      `[superhive-desktop] The Hive in this window (pid ${gone.pid}) exited${code === undefined ? "" : ` with code ${code}`}; checking whether hive restart / hive update replaced it.`,
    );
    void waitForSuccessor({
      dataDir,
      onStarting: (owner) =>
        console.log(
          `[superhive-desktop] ${owner.by || "Another program"} (pid ${owner.pid}) is starting a new Hive; waiting for it.`,
        ),
    })
      .catch(() => undefined)
      .then((successor) => {
        if (watch !== goneWatch || quitting || booting || owned) return;
        if (successor) {
          // 同一份数据上的新 Hive：窗口自己连回去，不打扰人
          console.log(
            `[superhive-desktop] ${t("connectedExisting", { origin: successor.origin })}`,
          );
          // 现在连的不是自己起的了：「允许局域网访问」交给起它的程序管，状态栏「来源」也跟着改
          serverInfo = {
            kind: "connected",
            origin: successor.origin,
            via: successor.source,
            appVersion: app.getVersion(),
            dataDir,
          };
          pushLan();
          refreshTray();
          if (successor.state) watchExternal(successor.state);
          secretDataDir = successor.state?.dataDir ?? dataDir;
          if (successor.origin === hiveOrigin) {
            if (mainWindow && !mainWindow.isDestroyed()) {
              void syncLocalCookie(mainWindow, successor.origin);
            }
            return; // 同一个地址：网页自己会重连
          }
          if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
          showSplash(mainWindow, "connecting");
          openHive(mainWindow, successor.origin);
          return;
        }
        if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
        // 自己起的正常退出（退出码 0）、别人起的退出后 server.json 被清掉了，又没人接上：
        // 是被 hive stop 这类命令停掉的，不是崩溃
        const recorded = readState(statePathFor(dataDir));
        const stopped = code === undefined ? recorded?.instanceId !== gone.instanceId : code === 0;
        if (stopped) failSplash(mainWindow, t("serverStoppedByOther"), t("serverStoppedTitle"));
        else if (code === undefined)
          failSplash(mainWindow, t("serverGone"), t("serverStoppedTitle"));
        else failSplash(mainWindow, t("serverStopped", { code: String(code) }));
        showMainWindow();
      });
  }

  async function syncLocalCookie(window: BrowserWindow, origin: string): Promise<boolean> {
    const secret = readConnectedLocalSecret();
    if (!secret) return true;
    try {
      await window.webContents.session.cookies.set({
        url: origin,
        name: "hive_local",
        value: secret,
        path: "/",
        httpOnly: true,
        sameSite: "strict",
        expirationDate: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** 在主窗口里载入本机 Hive 的网页（加载层还盖着，网页画好了再退场） */
  function openHive(window: BrowserWindow, origin: string): void {
    if (!isLoopbackOrigin(origin)) throw new Error(`Refusing non-loopback origin ${origin}`);
    let page = origin;
    if (devLauncher) {
      const expected = {
        launcher: devLauncher,
        repo: path.resolve(appRoot, "../../../.."),
        server: origin,
        alive: processExists,
      };
      const readRenderer = () => devRenderer(devMarkerFor(PREFERRED_PORT), expected);
      const renderer = readRenderer();
      if (!renderer || serverInfo?.kind !== "connected" || serverInfo.via !== "dev")
        throw new Error("没有找到当前仓库的 Vite 开发服务，请重新运行 pnpm run dev。");
      page = renderer.origin;
      const guard = createDevViteGuard({
        page,
        mainWebContentsId: window.webContents.id,
        initialRenderer: renderer,
        readRenderer,
      });
      const filter = { urls: [`${page}/*`] };
      // 开发模式下 Vite 预构建依赖带 immutable 缓存，绕开磁盘缓存避免换代后命中旧 viteId 响应头被拦。
      window.webContents.session.webRequest.onBeforeSendHeaders(filter, (details, done) => {
        done(guard.beforeSendHeaders(details));
      });
      // 只允许本次 Vite 的页面和资源。换代后重新核对标记，防止端口被别的服务接管。
      window.webContents.session.webRequest.onHeadersReceived(filter, (details, done) => {
        done(guard.headersReceived(details));
      });
      console.log(`[superhive-desktop] Vite HMR ${page}, Hive ${origin}`);
    }
    hiveOrigin = origin;
    allowedOrigin = page;
    splash?.controller.setPhase("loading");
    buildMenu();
    // 网页在加载层下面载入；先种好本机 HttpOnly cookie（写失败则回退到 #local= fragment），换了地址也不用重建窗口
    void syncLocalCookie(window, origin).then((cookieReady) => {
      if (window.isDestroyed()) return;
      const secret = !cookieReady ? readConnectedLocalSecret() : undefined;
      void window.loadURL(localBrowserUrl(page, secret)).catch(() => undefined);
    });
  }

  let booting = false;
  /** 起（或连上）本机 Hive，再在主窗口里加载网页；出错时停在加载画面上，点「重试」再来一遍 */
  async function boot(): Promise<void> {
    if (booting || quitting) return;
    booting = true;
    if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
    const window = mainWindow;
    showSplash(window, "starting");
    // 重试：之前在等的接替者不用再等了，之前连着的别人的 Hive 也不用再盯
    goneWatch += 1;
    clearInterval(externalTimer);
    try {
      const origin = await connect((phase) => splash?.controller.setPhase(phase));
      if (quitting || window.isDestroyed()) return;
      openHive(window, origin);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (!quitting && !window.isDestroyed()) failSplash(window, reason);
    } finally {
      booting = false;
      refreshTray();
    }
  }

  // ---------- 菜单 ----------
  function sendNewTerminal(): void {
    showMainWindow();
    const contents = mainContents();
    if (contents && !contents.isDestroyed()) contents.send(IPC.terminalNewRequest);
  }

  function sendTerminalLayout(action: TerminalLayoutAction): void {
    showMainWindow();
    const contents = mainContents();
    if (contents && !contents.isDestroyed()) contents.send(IPC.terminalLayoutRequest, action);
  }

  /** 有焦点的那一页：主窗口里嵌着的对方页面有焦点时是它，否则是有焦点的窗口的页面 */
  function focusedPage(): WebContents | undefined {
    const focused = allWebContents.getFocusedWebContents();
    if (focused && !focused.isDestroyed() && embedOf(focused)) return focused;
    const window = BrowserWindow.getFocusedWindow();
    return window && !window.isDestroyed() ? window.webContents : undefined;
  }

  function buildMenu(): void {
    const isMac = process.platform === "darwin";
    const template: MenuItemConstructorOptions[] = [
      ...(isMac
        ? [
            {
              label: app.name,
              submenu: [
                { role: "about" as const },
                ...(updateCheckEnabled
                  ? [{ label: t("checkForUpdates"), click: () => void checkUpdatesNow() }]
                  : []),
                { type: "separator" as const },
                { role: "services" as const },
                { type: "separator" as const },
                { role: "hide" as const },
                { role: "hideOthers" as const },
                { role: "unhide" as const },
                { type: "separator" as const },
                { role: "quit" as const },
              ],
            },
          ]
        : []),
      {
        label: t("file"),
        submenu: [
          { label: t("newTerminal"), accelerator: "Ctrl+`", click: sendNewTerminal },
          {
            label: t("joinRemote"),
            accelerator: "CmdOrCtrl+Shift+J",
            click: () => sendJoinRequest({ kind: "room" }),
          },
          ...(remoteServers.length
            ? [
                {
                  label: t("remoteServers"),
                  submenu: remoteServers.map((server) => ({
                    label: new URL(server.origin).host,
                    click: () => openRemote(server),
                  })),
                },
              ]
            : []),
          {
            label: t("openInBrowser"),
            enabled: Boolean(allowedOrigin),
            click: () =>
              allowedOrigin &&
              void shell.openExternal(localBrowserUrl(allowedOrigin, readConnectedLocalSecret())),
          },
          { type: "separator" },
          isMac ? { role: "close" } : { role: "quit" },
        ],
      },
      { role: "editMenu", label: t("edit") },
      {
        label: t("view"),
        submenu: [
          // 这三项作用在有焦点的那一页：主窗口右边嵌着的别人的房间有焦点时是它
          // （Electron 自带的 reload 角色总是重新载入整个主窗口的本机页面）
          {
            label: t("reload"),
            accelerator: "CmdOrCtrl+R",
            click: () => focusedPage()?.reload(),
          },
          {
            label: t("forceReload"),
            accelerator: "Shift+CmdOrCtrl+R",
            click: () => focusedPage()?.reloadIgnoringCache(),
          },
          {
            label: t("toggleDevTools"),
            accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I",
            click: () => focusedPage()?.toggleDevTools(),
          },
          { type: "separator" },
          {
            id: "terminal-maximize",
            label: t("toggleTerminalMaximized"),
            accelerator: "CmdOrCtrl+Shift+M",
            click: () => sendTerminalLayout("maximize"),
          },
          {
            id: "terminal-position",
            label: t("toggleTerminalPosition"),
            accelerator: "CmdOrCtrl+Alt+P",
            click: () => sendTerminalLayout("position"),
          },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu", label: t("window") },
      {
        role: "help",
        label: t("help"),
        submenu: [
          {
            label: t("docs"),
            click: () => void shell.openExternal(lang === "zh" ? DOCS_URL : `${DOCS_URL}en/`),
          },
          { label: t("issues"), click: () => void shell.openExternal(ISSUES_URL) },
          { label: t("openLogs"), click: () => void shell.openPath(dataDir) },
          ...(!isMac && updateCheckEnabled
            ? [
                { type: "separator" as const },
                { label: t("checkForUpdates"), click: () => void checkUpdatesNow() },
              ]
            : []),
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  // ---------- 常驻后台、登录后自动打开（见 background.ts、login-item.ts、cli-autostart.ts） ----------
  const isolated = Boolean(process.env.SUPERHIVE_DESKTOP_DATA_DIR);
  /** 为什么退出：更新重启、关机注销时不问「退出后 Hive 会停止」 */
  let quitReason: QuitReason = "user";
  /** 正在问「退出后 Hive 会停止」：又按了一次退出不再叠一个 */
  let quitAsking = false;
  /** 这次是登录后自动打开的：在后台把 Hive 跑起来，不弹窗口；人打开窗口后就不算了 */
  let startHidden = false;
  let tray: Tray | undefined;
  /** 退出前查会断掉什么：等不了太久，查不到就按「不知道」说 */
  const quickHive = createLocalHiveGet({
    origin: () => owned?.origin,
    fetch,
    localSecret: readConnectedLocalSecret,
    timeoutMs: 2_000,
  });

  const readTextFile = (file: string): string | undefined => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  };
  const cliInput = () => ({
    platform: process.platform,
    home: homedir(),
    appData: process.env.APPDATA,
  });
  /** 终端的 hive autostart 开着 */
  const cliAutostartOn = () => cliAutostartInstalled(cliInput(), existsSync).length > 0;
  let loginBackendCache: LoginItemBackend | undefined;
  const loginBackend = (): LoginItemBackend => {
    loginBackendCache ??= loginItemBackend({
      platform: process.platform,
      packaged: app.isPackaged,
      isolated,
      execPath: process.execPath,
      home: homedir(),
      xdgConfigHome: process.env.XDG_CONFIG_HOME,
      appImage: process.env.APPIMAGE,
      squirrel: process.platform === "win32" && existsSync(updateExePath(process.execPath)),
    });
    return loginBackendCache;
  };
  const autostartSupported = () => loginBackend().kind !== "unsupported";
  const loginItemOptions = (backend: Extract<LoginItemBackend, { kind: "electron" }>) => ({
    ...(backend.path ? { path: backend.path } : {}),
    ...(backend.args ? { args: backend.args } : {}),
  });

  /** 系统里登记的登录项现在是什么状态（人可能在系统设置里关掉过，每次都现查） */
  function loginItemStatus(): { enabled: boolean; requiresApproval?: true } {
    const backend = loginBackend();
    if (backend.kind === "unsupported") return { enabled: false };
    if (backend.kind === "xdg") return { enabled: existsSync(backend.file) };
    try {
      const settings = app.getLoginItemSettings(loginItemOptions(backend));
      if (process.platform !== "darwin") return { enabled: settings.openAtLogin };
      // macOS 13 起：登记了但要人在系统设置 → 通用 → 登录项里允许
      const approval = settings.status === "requires-approval";
      return {
        enabled: settings.openAtLogin || settings.status === "enabled" || approval,
        ...(approval ? { requiresApproval: true as const } : {}),
      };
    } catch {
      return { enabled: false };
    }
  }

  /** 写给 CLI 看的状态（hive autostart on 时据此提醒一句）；没开过也没写过就不写 */
  function recordAutostart(enabled: boolean): void {
    const file = path.join(dataDir, DESKTOP_AUTOSTART_FILE);
    if (!enabled && !existsSync(file)) return;
    try {
      mkdirSync(dataDir, { recursive: true });
      const record = desktopAutostartRecord(
        enabled,
        loginItemApp({
          platform: process.platform,
          execPath: process.execPath,
          appImage: process.env.APPIMAGE,
        }),
        new Date(),
      );
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    } catch (error) {
      console.warn(`[superhive-desktop] Couldn't write ${file}: ${String(error)}`);
    }
  }

  /**
   * 改系统里的登录项，再回头查一遍改上没有：macOS 登记失败时 setLoginItemSettings 不报错（ad-hoc 签名、
   * 系统不认这个包时就会这样），不查的话人以为开着、重启后 Hive 却起不来。没改成就抛错，给 CLI 看的那份按实际写
   */
  function setLoginItem(enabled: boolean): void {
    const backend = loginBackend();
    if (backend.kind === "unsupported") throw new Error(t("autostartUnsupported"));
    if (backend.kind === "xdg") {
      if (enabled) {
        mkdirSync(path.dirname(backend.file), { recursive: true });
        writeFileSync(backend.file, backend.content, { mode: 0o644 });
      } else rmSync(backend.file, { force: true });
    } else app.setLoginItemSettings({ openAtLogin: enabled, ...loginItemOptions(backend) });
    // 「等人在系统设置里允许」也算登记上了（loginItemStatus 里 enabled 为 true），网页另外提示去允许
    const actual = loginItemStatus().enabled;
    recordAutostart(actual);
    if (actual !== enabled)
      throw new Error(t(enabled ? "autostartNotRegistered" : "autostartNotRemoved"));
  }

  const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

  /** 关掉终端的 hive autostart（同 hive autostart off） */
  function disableCli(): void {
    const removed = disableCliAutostart(cliInput(), {
      exists: existsSync,
      remove: (file) => rmSync(file, { force: true }),
      run: (command, args) => {
        const result = spawnSync(command, args, {
          stdio: "ignore",
          windowsHide: true,
          timeout: 10_000,
        });
        if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
      },
    });
    if (removed.length)
      console.log(`[superhive-desktop] Turned off hive autostart: removed ${removed.join(", ")}.`);
  }

  function autostartState(): AutostartState {
    const backend = loginBackend();
    const cli = cliAutostartOn();
    if (backend.kind === "unsupported")
      return { supported: false, reason: backend.reason, enabled: false, cli };
    const status = loginItemStatus();
    return {
      supported: true,
      enabled: status.enabled,
      ...(status.requiresApproval ? { requiresApproval: true } : {}),
      cli,
    };
  }

  function pushAutostart(state: AutostartState = autostartState()): void {
    const contents = mainContents();
    if (contents && !contents.isDestroyed()) contents.send(IPC.autostartChanged, state);
    refreshTray();
  }

  /**
   * 改「登录后自动打开」。打开时终端的 hive autostart 也开着：没带 replaceCli 就先不改（网页据返回的 cli 再问），
   * 带了就先关掉它——一台电脑只留一个登录后拉起 Hive 的入口
   */
  function setAutostart(request: AutostartRequest): AutostartState {
    if (!autostartSupported()) throw new Error(t("autostartUnsupported"));
    const replaceCli = request.enabled && cliAutostartOn();
    if (replaceCli && !request.replaceCli) return autostartState();
    // 先登记桌面端的、查过确实登记上了，再关终端那个（handOverLoginItem）
    const outcome = handOverLoginItem({
      enableDesktop: () => setLoginItem(request.enabled),
      cliOn: replaceCli,
      disableCli,
    });
    const state = autostartState();
    pushAutostart(state);
    if (!outcome.ok)
      throw new Error(
        outcome.failed === "desktop"
          ? t("autostartFailed", { reason: reasonOf(outcome.error) })
          : // 桌面端的已经开了，只是终端那个没关掉：两个都开着（网页据 cli 提示），总比都没开好
            t("autostartCliNotRemoved", { reason: reasonOf(outcome.error) }),
      );
    return state;
  }

  /**
   * 换成自带的 Server 以后：打开登录后自动打开，登记上了再把终端那个关掉（顺序同 setAutostart）。
   * 出错不影响已经换好的 Server，弹框说清；桌面端的没登记上时终端那个不动，至少下次登录还有 Hive
   */
  function switchAutostartToDesktop(cliOn: boolean): void {
    const outcome = handOverLoginItem({
      enableDesktop: () => setLoginItem(true),
      cliOn,
      disableCli,
    });
    pushAutostart();
    if (outcome.ok) return;
    const reason = reasonOf(outcome.error);
    if (outcome.failed === "cli") tell("autostartCliFailed", { reason });
    else tell(cliOn ? "takeoverAutostartFailedCli" : "takeoverAutostartFailed", { reason });
  }

  /** macOS：打开「系统设置 → 通用 → 登录项」 */
  async function openLoginItemsSettings(): Promise<boolean> {
    if (process.platform !== "darwin") return false;
    await shell.openExternal("x-apple.systempreferences:com.apple.LoginItems-Settings.extension");
    return true;
  }

  /** 托盘菜单里勾「登录后自动打开」：终端的 hive autostart 开着时先问要不要改成由桌面端负责 */
  async function toggleAutostartFromTray(enabled: boolean): Promise<void> {
    try {
      let replaceCli = false;
      if (enabled && cliAutostartOn()) {
        showMainWindow();
        replaceCli = await askConfirm((language) => ({
          title: text(language, "trayAutostart"),
          message: text(language, "autostartCliOn"),
          confirmLabel: text(language, "autostartReplaceCli"),
          cancelLabel: text(language, "cancel"),
        }));
        if (!replaceCli) {
          refreshTray();
          return;
        }
      }
      const state = setAutostart({ enabled, replaceCli });
      // macOS 要人在系统设置里允许：人在用托盘、窗口关着，网页里的提示看不到，这里问一句
      if (state.requiresApproval) {
        showMainWindow();
        const open = await askConfirm((language) => ({
          title: text(language, "trayAutostart"),
          message: text(language, "autostartNeedsApproval"),
          confirmLabel: text(language, "autostartOpenSettings"),
          cancelLabel: text(language, "later"),
        }));
        if (open) await openLoginItemsSettings();
      }
    } catch (error) {
      refreshTray();
      // 人在用托盘、窗口关着：先亮出来，不然提示留在藏起来的窗口里
      showMainWindow();
      // setAutostart 抛的已经是按界面语言写好的一句，原样给人看
      const message = reasonOf(error);
      tellMessage("autostartTitle", () => message);
    }
  }

  /** 告诉人出了什么事（开机自启没改成）：网页里一个按钮的弹窗，问不了时系统对话框 */
  function tell(key: TextKey, params: Record<string, string>): void {
    tellMessage("autostartTitle", (language) => text(language, key, params));
  }

  function tellMessage(title: TextKey, message: (language: Lang) => string): void {
    void askConfirm(
      (language) => ({
        title: text(language, title),
        message: message(language),
        confirmLabel: text(language, "close"),
        acknowledge: true,
      }),
      "warning",
    );
  }

  type AskTexts = {
    title: string;
    message: string;
    confirmLabel: string;
    cancelLabel?: string;
    acknowledge?: boolean;
  };
  /**
   * 问人：网页里能问就用网页的确认弹窗，问不了（没有窗口、停在出错页、老网页）用系统对话框。
   * acknowledge：只是告诉人一件事，只有一个按钮
   */
  async function askConfirm(
    build: (language: Lang) => AskTexts,
    type: "question" | "warning" = "question",
  ): Promise<boolean> {
    const outcome = await pagePrompts.ask({
      kind: "confirm",
      texts: { zh: build("zh"), en: build("en") },
    });
    if (outcome.handled) return outcome.result === "confirmed";
    return confirmInDialog(build(lang), type);
  }

  /** 网页里问不了时：系统对话框（主窗口看得见就挂在它上面） */
  async function confirmInDialog(texts: AskTexts, type: "question" | "warning"): Promise<boolean> {
    const parent =
      mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined;
    const buttons = texts.acknowledge
      ? [texts.confirmLabel]
      : [texts.confirmLabel, texts.cancelLabel ?? t("cancel")];
    const options = {
      type,
      message: texts.title,
      detail: texts.message,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
    };
    const { response } = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    return !texts.acknowledge && response === 0;
  }

  function trayHive(): TrayHive {
    if (owned) return "owned";
    if (booting || takingOver || startingOwned) return "starting";
    if (serverInfo?.kind === "connected") return "connected";
    return "stopped";
  }

  /** 托盘（macOS 是菜单栏）图标：打开窗口、Hive 的状态、登录后自动打开、退出 */
  function createTray(): void {
    if (tray) return;
    const mac = process.platform === "darwin";
    const image = nativeImage.createFromPath(
      path.join(appRoot, mac ? "trayTemplate.png" : "tray.png"),
    );
    if (image.isEmpty()) {
      console.warn("[superhive-desktop] Tray icon is missing; running without a tray icon.");
      return;
    }
    if (mac) image.setTemplateImage(true);
    try {
      tray = new Tray(image);
    } catch (error) {
      // 有的 Linux 桌面没有托盘
      console.warn(`[superhive-desktop] Couldn't create the tray icon: ${String(error)}`);
      return;
    }
    tray.setToolTip(t("trayTooltip"));
    // Windows 上单击图标回到窗口（右键出菜单）；macOS、Linux 单击就是菜单
    if (process.platform === "win32") tray.on("click", () => showMainWindow());
    refreshTray();
  }

  function refreshTray(): void {
    if (!tray || tray.isDestroyed()) return;
    const autostart = autostartSupported() ? loginItemStatus().enabled : undefined;
    const template = trayMenuItems(lang, {
      hive: trayHive(),
      autostart,
      behind: serverBehind(),
    }).map((item): MenuItemConstructorOptions => {
      switch (item.id) {
        case "separator":
          return { type: "separator" };
        case "status":
          return { label: item.label, enabled: false };
        case "open":
          return { label: item.label, click: () => showMainWindow() };
        case "updateHive":
          return { label: item.label, click: () => void updateHiveFromTray() };
        case "autostart":
          return {
            label: item.label,
            type: "checkbox",
            checked: item.checked === true,
            click: (menuItem) => void toggleAutostartFromTray(menuItem.checked),
          };
        case "quit":
          return { label: item.label, click: () => app.quit() };
      }
    });
    tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  /** Windows / Linux 第一次关窗口缩到托盘时提示一句「还在后台运行」，之后不再提示 */
  const backgroundNoticeFile = () => path.join(app.getPath("userData"), "background-notice.json");
  function noteBackground(): void {
    if (process.platform === "darwin" || existsSync(backgroundNoticeFile())) return;
    try {
      writeFileSync(
        backgroundNoticeFile(),
        `${JSON.stringify({ shownAt: new Date().toISOString() })}\n`,
      );
    } catch {
      // 记不下来就下次再提示一次
    }
    const notice = backgroundNotice(lang, process.platform);
    // Windows：托盘气泡不用 AppUserModelID，系统通知要和开始菜单快捷方式的 ID 对上才弹得出来
    if (process.platform === "win32" && tray && !tray.isDestroyed()) {
      tray.displayBalloon({ title: notice.title, content: notice.body, iconType: "info" });
      return;
    }
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title: notice.title, body: notice.body, silent: true });
    notification.on("click", () => showMainWindow());
    notification.show();
  }

  /** 停掉自带的 Hive 会断掉什么（查不到的项是 undefined） */
  async function stopImpact(): Promise<QuitImpact> {
    return readStopImpact(quickHive);
  }

  /** 人主动退出、Hive 归桌面端管时：先说清退出会断掉什么，可以选「只关窗口，留在后台」 */
  async function confirmQuit(): Promise<boolean> {
    if (!owned) return true;
    const impact = await stopImpact();
    if (!needsQuitConfirm({ owned: Boolean(owned), reason: "user", impact })) return true;
    // 网页的确认弹窗要窗口看得见
    showMainWindow();
    return askConfirm((language) => quitPromptTexts(language, impact), "warning");
  }

  /**
   * 关机、注销：不拦（拦了系统会提示「SuperHive 阻止了注销」）。macOS 上可能先收到退出、后收到关机：
   * 这时「退出后 Hive 会停止」已经在问了，不等人回答，直接停掉 Hive 退出
   */
  function systemQuit(): void {
    markSystemQuit();
    if (quitAsking) shutdown();
  }

  /** 系统要关机、注销了：记下时间，关机被取消、过了一会儿人再退出时按人退出算（currentQuitReason） */
  let systemQuitAt: number | undefined;
  function markSystemQuit(): void {
    quitReason = "system";
    systemQuitAt = Date.now();
  }

  /** 选了「只关窗口，留在后台」 */
  function stayInBackground(): void {
    quitReason = "user";
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
    noteBackground();
  }

  // 只记阶段和数量，页面地址、命令行、异常原文都可能有口令。
  function quitLog(message: string): void {
    appendLogLine(path.join(app.getPath("userData"), "quit.log"), `pid=${process.pid} ${message}`);
  }

  /** 真退出：收掉终端、别人的页面，停掉自带的 Hive，再退出应用 */
  function shutdown(): void {
    if (shutdownPhase !== "idle") return;
    quitting = true;
    shutdownPhase = "cleanup";
    quitLog(
      `cleanup reason=${quitReason} server=${owned ? "owned" : startingOwned ? "starting" : "none"}`,
    );
    // 一项清理失败也不能跳过停 Server，或把应用留在无法再退出的状态。
    const clean = (name: string, action: () => void) => {
      try {
        action();
      } catch {
        quitLog(`cleanup failed: ${name}`);
      }
    };
    // 新版已经准备好：起替换脚本（Mac），等这个进程退出后换上新版本
    clean("installer", () => installer?.onQuit());
    clean("gate", () => gate?.dispose());
    clean("prompts", () => pagePrompts.dispose());
    clean("terminals", () => terminals.disposeAll());
    // 别人的页面（嵌在主窗口里的、单独的窗口）和右下角那一页先收掉：实测留着它们到真正退出那一刻，
    // 主进程在 will-quit 之后卡住不退（不发 quit，进程一直挂着）
    for (const origin of [...embeds.keys()]) clean("embed", () => destroyEmbed(origin));
    clean("dock", destroyCornerDock);
    clean("splash", removeSplash);
    for (const id of [...storageProbes.keys()])
      clean("storage", () => allWebContents.fromId(id)?.close());
    for (const window of [...remoteWindows.values()])
      if (!window.isDestroyed()) clean("remote", () => window.destroy());
    clean("updateCoordinator", () => coordinator?.dispose());
    clearInterval(externalTimer);
    if (tray && !tray.isDestroyed()) clean("tray", () => tray?.destroy());
    tray = undefined;
    const server = owned;
    owned = undefined;
    // 自带的 Server 还在起（接管别人起的到一半、刚开机）：等它起完再停，不然留下一个没人管的进程
    void (async () => {
      const current = server ?? (await startingOwned);
      if (current) {
        quitLog("stopping server");
        await current.stop({ onTimeout: () => quitLog("server stop timeout") });
      }
    })()
      .catch(() => quitLog("server startup or stop failed"))
      // SIGTERM 从原生代码进入 before-quit。没有自带 Server 时，Promise 的微任务会在
      // preventDefault 生效前重入 app.quit()，关完窗口只发 window-all-closed，进程留着不退。
      // 必须等这一轮事件返回，再发第二次退出请求。
      .finally(() => setImmediate(finishQuit));
  }

  function finishQuit(): void {
    shutdownPhase = "quit";
    quitLog("app.quit");
    // 等人确认、等 Server 落盘期间绝不强退。这里只防窗口阻止关闭或 Electron 关窗后没退。
    const timer = setTimeout(() => {
      quitLog(
        `app.quit timeout windows=${BrowserWindow.getAllWindows().length} pages=${allWebContents.getAllWebContents().length}`,
      );
      app.exit(1);
    }, 5_000);
    app.once("will-quit", () => quitLog("will-quit"));
    app.once("quit", () => {
      clearTimeout(timer);
      quitLog("quit");
    });
    app.quit();
  }

  // ---------- 生命周期 ----------
  app.on("second-instance", (_event, argv) => {
    const link = deepLinkFromArgv(argv);
    if (link) handleDeepLink(link);
    else showMainWindow();
  });
  app.on("activate", () => showMainWindow());
  // 关掉所有窗口也不退出：Hive 留在后台（Windows / Linux 关窗口会缩到托盘，见 createMainWindow 的 close）
  app.on("window-all-closed", () => undefined);
  // 退出前先问「退出后 Hive 会停止」（confirmQuit）。别的程序让它退出（SIGTERM、不带参数的 kill、
  // 别的程序叫它退）也按人主动退出算，照样先问（mac-book #716）：quitReason 默认就是 "user"。
  // 只有关机、注销（systemQuit）和更新重启（quitReason 为 "update"）不问。测试要退出时得点「退出并停止 Hive」，
  // 见 test/packaged.smoke.ts
  app.on("before-quit", (event) => {
    if (shutdownPhase === "quit") return;
    event.preventDefault();
    if (shutdownPhase === "cleanup") return;
    // 关机、注销被取消了（别的程序拦下、人点了取消）：之后人自己退出照样先问
    quitReason = currentQuitReason(quitReason, systemQuitAt, Date.now());
    // 已经在问「退出后 Hive 会停止」：问题可能在被关掉（藏起来）的窗口里，亮出来，不然再点退出也没反应
    if (quitAsking) {
      if (quitReason === "user") showMainWindow();
      else shutdown();
      return;
    }
    const reason = quitReason;
    void (async () => {
      if (reason === "user") {
        quitAsking = true;
        let ok = true;
        try {
          ok = await confirmQuit();
        } catch {
          // 问不了就按原来的直接退出
        } finally {
          quitAsking = false;
        }
        // 等人回答的时候系统要关机了、或者开始更新重启：已经退了（systemQuit），或者不再按人的回答拦着
        if (shutdownPhase !== "idle") return;
        if (!ok && quitReason === "user") {
          stayInBackground();
          return;
        }
      }
      shutdown();
    })();
  });

  void app.whenReady().then(async () => {
    lang = langFor(app.getLocale());
    splashTheme = loadSplashTheme(splashThemeFile());
    app.setAboutPanelOptions({
      applicationName: "SuperHive",
      applicationVersion: app.getVersion(),
      website: DOCS_URL,
    });
    session.defaultSession.setPermissionRequestHandler(
      (contents, permission, callback, details) => {
        const scope = {
          media: "mediaTypes" in details ? details.mediaTypes : undefined,
          isMainFrame: details.isMainFrame,
        };
        const ok = permissionOk(permission, details.requestingUrl ?? contents.getURL(), scope);
        if (!ok || process.platform !== "darwin" || !isMicrophoneOnly(permission, scope)) {
          callback(ok);
          return;
        }
        // Mac 上先让系统问人：不先问的话，第一次录到的全是静音
        systemPreferences.askForMediaAccess("microphone").then(callback, () => callback(false));
      },
    );
    session.defaultSession.setPermissionCheckHandler(
      (_contents, permission, requestingOrigin, details) =>
        permissionOk(permission, requestingOrigin, {
          media: [details.mediaType],
          isMainFrame: details.isMainFrame,
        }),
    );
    remoteServers = loadRemoteServers(remoteFile());
    const remoteSession = session.fromPartition(REMOTE_PARTITION);
    // 告诉别人服务器的页面「这个客户端替你弹系统通知」：页面第一行脚本就读得到，不用等注入（见 remote-toast.ts）
    remoteSession.setUserAgent(`${remoteSession.getUserAgent()} ${REMOTE_UA_TOKEN}`);
    remoteSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(remotePermissionOk(permission, details.requestingUrl ?? contents.getURL()));
    });
    remoteSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
      remotePermissionOk(permission, requestingOrigin),
    );
    // 读写对方存储的那一页不下载东西（对方回个附件也不弹另存为）
    remoteSession.on("will-download", (event, _item, contents) => {
      if (contents && storageProbes.has(contents.id)) event.preventDefault();
    });
    // 只有装好的正式包才注册 superhive://：开发时跑的 Electron 不能抢走已安装客户端的链接
    if (app.isPackaged && !process.env.SUPERHIVE_DESKTOP_DATA_DIR) {
      app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
    }
    buildMenu();
    startHidden = openedAtLogin({
      platform: process.platform,
      argv: process.argv,
      ...(process.platform === "darwin"
        ? { wasOpenedAtLogin: app.getLoginItemSettings().wasOpenedAtLogin }
        : {}),
    });
    if (startHidden)
      console.log("[superhive-desktop] Opened at login: starting the Hive in the background.");
    else showInDock();
    createTray();
    // 关机、注销：不拦（拦了系统会提示「SuperHive 阻止了注销」），照常停掉 Hive 退出。powerMonitor 要 ready 之后才能用
    powerMonitor.on("shutdown", () => systemQuit());
    // 「重启以更新」（Windows 的 quitAndInstall 先关窗口、不先发 before-quit）：调它之前已经标好（beforeRestart），
    // 这里兜底别的路子调到的 quitAndInstall
    if (process.platform === "win32") {
      autoUpdater.on("before-quit-for-update", () => {
        quitReason = "update";
        quitting = true;
      });
    }
    // 人可能在系统设置里关掉过：按系统里的实际状态更新给 CLI 看的那份
    if (autostartSupported()) recordAutostart(loginItemStatus().enabled);
    // 从访达 / Dock 打开时 PATH 不全、也没有终端里设的代理变量，本机 Agent 和终端都要用到
    const shellEnv = await loginShellEnv();
    if (shellEnv?.PATH) process.env.PATH = mergePath(shellEnv.PATH, process.env.PATH);
    mergeProxyEnv(process.env, shellEnv);
    await boot();
    appStarted = true;
    // 冷启动时带进来的深链接：macOS 在 open-url 里排队，Windows / Linux 在命令行参数里
    const initial = deepLinkFromArgv(process.argv);
    if (initial) queuedLinks.push(initial);
    for (const link of queuedLinks.splice(0)) handleDeepLink(link);
    if (updateCheckEnabled) {
      // 清掉上次下载了但没换上的临时文件（Mac 暂存在 .app 旁边的目录）
      updateInstaller().cleanup();
      updateCoordinator().start();
    }
  });
}
