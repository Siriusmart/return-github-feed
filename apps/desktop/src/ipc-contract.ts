import type { InstallFailure, ProxyView } from "./update-install.js";
import type { BringAgentAsk, LegacySession, RemoteRoomView } from "./remote-rooms.js";
import type { TakeoverView } from "./version-skew.js";

/** 主进程与 preload 共用的 IPC 通道名和数据形状（preload 只引类型和常量，打包时内联） */
export const IPC = {
  terminalCreate: "superhive:terminal:create",
  terminalWrite: "superhive:terminal:write",
  terminalResize: "superhive:terminal:resize",
  terminalKill: "superhive:terminal:kill",
  /** 页面刷新后列出这个页面名下还在跑的终端 */
  terminalList: "superhive:terminal:list",
  /** 接回一个终端，拿到最近的输出用来回放 */
  terminalAttach: "superhive:terminal:attach",
  terminalData: "superhive:terminal:data",
  terminalExit: "superhive:terminal:exit",
  /** 主进程菜单「新建终端」通知页面 */
  terminalNewRequest: "superhive:terminal:new-request",
  /** 主进程菜单「最大化终端」「切换终端位置」通知页面 */
  terminalLayoutRequest: "superhive:terminal:layout-request",
  /** 网页把顶栏高度和主题颜色同步给主进程（overlay 配色、红黄绿按钮位置） */
  titlebarAppearance: "superhive:titlebar:appearance",
  /** 主进程通知页面进出全屏 */
  windowFullscreen: "superhive:window:fullscreen",
  /** preload 同步问主进程：这个页面能不能拿到桌面端能力（答本机 Hive 的地址，或 null） */
  originQuery: "superhive:origin:query",
  /** 网页首屏画好了：主进程收起启动加载画面 */
  appReady: "superhive:app:ready",
  /**
   * 点了本机页面自己弹的系统通知：把主窗口提到前面，最小化了先恢复。页面里的 window.focus()
   * 在 Windows 上恢复不了最小化的窗口
   */
  windowShow: "superhive:window:show",
  /** 输入框「添加附件」：系统选文件窗口，起始目录是房间工作区 */
  pickFiles: "superhive:files:pick",
  /** 工作区、工作目录「选择文件夹…」：系统选文件夹窗口，网页给的路径只用作起始位置（见 folder-picker.ts） */
  pickFolder: "superhive:folder:pick",
  /** 有没有新版（主进程缓存的检查结果，没有就是 null） */
  updateGet: "superhive:update:get",
  /** 打开新版的下载地址或发布页：网页只说打开哪个，地址由主进程自己取 */
  updateOpen: "superhive:update:open",
  /** 「忽略这个版本」 */
  updateDismiss: "superhive:update:dismiss",
  /** 客户端更新后还没看过的那一版（没有就是 null）：网页在右下角出「已更新到 x」 */
  updateWhatsNew: "superhive:update:whats-new",
  /** 「已更新到 x」看过了（点 × 或展开）：网页只给版本号，只认客户端现在的版本 */
  updateWhatsNewSeen: "superhive:update:whats-new-seen",
  /** 「下载并更新」：网页只给版本号，要下载什么由主进程从检查结果里挑 */
  updateInstall: "superhive:update:install",
  /** 「取消」下载（Windows 下载完、Squirrel 在装时不能取消） */
  updateCancel: "superhive:update:cancel",
  /** 「重启以更新」：先看有没有本机 Agent 在执行任务，有就等人选等它们做完还是立即重启 */
  updateRestart: "superhive:update:restart",
  /** 取消「等任务做完再重启」 */
  updateCancelRestart: "superhive:update:cancel-restart",
  /** 网页「检查更新」：马上查一次，结果交给网页自己显示（不弹系统对话框） */
  updateCheckNow: "superhive:update:check-now",
  /** 自动更新模式（自动下载 / 仅提示 / 关闭）：读、改、状态变化时推给页面（见 update-mode.ts） */
  updateSettingsGet: "superhive:update:settings:get",
  updateSettingsSet: "superhive:update:settings:set",
  updateSettingsChanged: "superhive:update:settings:changed",
  /** 主进程查到新版、安装进度变了（或提示该收起）时通知页面 */
  updateChanged: "superhive:update:changed",
  /** 打开过的别人的服务器 */
  remoteList: "superhive:remote:list",
  /** 打开（或切到）别人的服务器：网页只给地址，主进程自己校验 */
  remoteOpen: "superhive:remote:open",
  /** 忘掉一个服务器（关窗口、清掉访客凭证） */
  remoteRemove: "superhive:remote:remove",
  /** 打开、关掉一台服务器的系统通知（客户端替它的页面弹的那些，见 remote-toast.ts） */
  remoteNotify: "superhive:remote:notify",
  /**
   * 在主窗口右边显示别人的房间（左侧栏不变），或切回本机房间（null）。
   * 那个服务器开着单独的窗口时照旧切到那个窗口
   */
  remoteShow: "superhive:remote:show",
  /** 本机页面右边留给别人房间的那块的位置（见 remote-embed.ts 的 EmbedFrame），没有了发 null */
  remoteFrame: "superhive:remote:frame",
  /**
   * 右边放着别人的房间时，右下角那一列（提醒、更新卡片）在本机页面里的位置（CSS 像素）：主进程把盖在对方页面上的
   * 那一块照着摆（见 corner-dock.ts），没有提示了发 null
   */
  remoteDock: "superhive:remote:dock",
  /** 右键「在新窗口打开」：在单独的窗口里打开（主窗口里嵌着的那一页收掉） */
  remoteOpenWindow: "superhive:remote:open-window",
  /** 嵌在主窗口里的对方页面点了「收起左侧栏」：本机页面切自己的左侧栏 */
  remoteSidebarToggle: "superhive:remote:sidebar-toggle",
  /** 服务器列表或窗口开关变了 */
  remoteChanged: "superhive:remote:changed",
  /** 「允许局域网设备访问」开关：读、改（改了会重启内置 Server）、状态变了时推给页面 */
  lanGet: "superhive:lan:get",
  lanSet: "superhive:lan:set",
  lanChanged: "superhive:lan:changed",
  /** 「对外访问地址」（同 hive start --public-url）：改了会交接重启内置 Server */
  lanPublicUrl: "superhive:lan:public-url",
  /** Windows 上只读检查防火墙有没有拦这个 exe */
  lanFirewall: "superhive:lan:firewall",
  /** 窗口里的 Hive 是桌面端自己起的还是连上已有的（状态栏写明，免得看到陌生房间不知道为什么） */
  serverInfo: "superhive:server:info",
  /**
   * 连着的 Server 比客户端旧：就地换成桌面端自带的（旧 Server 交接退出，本机 Agent 不下线），网页换成新 Server 的。
   * 带 { autostart: true } 时换好后打开「登录后自动打开」，终端的 hive autostart 开着就一起关掉（见 TakeoverRequest）
   */
  serverTakeover: "superhive:server:takeover",
  /** 「登录电脑后自动打开 SuperHive」：读、改、状态变了时推给页面（见 login-item.ts） */
  autostartGet: "superhive:autostart:get",
  autostartSet: "superhive:autostart:set",
  autostartChanged: "superhive:autostart:changed",
  /** macOS 登录项要人在系统设置里批准：打开系统设置的「登录项」那一页 */
  autostartOpenSettings: "superhive:autostart:open-settings",
  /** 菜单或 superhive:// 链接让页面弹出「加入别人的房间」/「带 Agent 加入」 */
  joinRequest: "superhive:join:request",
  /**
   * 「加入别人的房间」面板：粘贴的邀请链接（或 superhive:// 唤起带来的）是哪台服务器、哪个房间、什么时候到期、
   * 你在那边有没有身份——主进程替页面去对方服务器上查（见 remote-join.ts）
   */
  joinInspect: "superhive:join:inspect",
  /** 面板里点了「加入」：主进程换邀请、把身份存进对方页面的存储，要带 Agent 的顺手拿到接入凭证 */
  joinRun: "superhive:join:run",
  /**
   * 嵌着的对方页面点了「带入我的 Agent」：本机页面弹出选本机 Agent 的面板（BringAgentRequest），
   * 人点「带进去」后照旧用 joinRun 拿凭证、交给本机 Hive
   */
  bringAgentRequest: "superhive:remote:bring-agent",
  /**
   * 本机页面开始 / 停止接 bringAgentRequest：接着的时候才告诉嵌着的对方页面「带入我的 Agent」交给桌面端，
   * 没人接（老网页、页面刷新中）时对方页面照旧弹它自己的对话框
   */
  bringAgentListen: "superhive:remote:bring-agent-listen",
  /**
   * 主进程要人确认（superhive:// 链接要不要加入）、要「检查新版本…」时，交给主窗口里的网页用自己的弹窗、
   * 更新卡片显示，不弹系统对话框（见 page-prompts.ts）
   */
  promptRequest: "superhive:prompt:request",
  /** 网页开始 / 停止接 promptRequest：主进程据此决定交给网页、排队，还是退回系统对话框 */
  promptListen: "superhive:prompt:listen",
  /** 网页的回答 */
  promptAnswer: "superhive:prompt:answer",
} as const;

/**
 * 「登录电脑后自动打开 SuperHive」的状态。
 * supported=false：开发版、测试实例（reason）；
 * requiresApproval：macOS 上登记了，但要人在系统设置 → 通用 → 登录项里允许才会生效；
 * cli：终端的 hive autostart 开着（一台电脑只留一个登录后拉起 Hive 的入口，见 cli-autostart.ts）
 */
export type AutostartState = {
  supported: boolean;
  reason?: "dev" | "isolated";
  enabled: boolean;
  requiresApproval?: boolean;
  cli: boolean;
};

/**
 * 改「登录后自动打开」。replaceCli：终端的 hive autostart 开着时，打开前先把它关掉（人在网页里确认过）；
 * 开着它又没带 replaceCli 时不改，返回的状态里 cli 还是 true，网页据此再问
 */
export type AutostartRequest = { enabled: boolean; replaceCli?: boolean };

/** 「换成桌面端自带的 Server」带的选择：autostart=同时打开登录后自动打开（终端的 hive autostart 开着时必须带） */
export type TakeoverRequest = { autostart?: boolean };

/** 确认弹窗的文案：主进程按中英文各给一份，网页按自己的界面语言挑（网页可以和系统语言不一样） */
export type PromptTexts = {
  title: string;
  message?: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** 只是告诉人一件事：只留确认那一个按钮（老网页不认，照样多一个「取消」，点哪个都一样） */
  acknowledge?: boolean;
};

/**
 * 主进程交给网页的请求。confirm：二次确认（网页用 confirmAction）；
 * update-check：菜单「检查新版本…」，网页走状态栏「检查更新」同一套（右下角提示、更新弹窗和卡片）；
 * join：superhive:// 链接要加入别人的房间，网页弹出「加入别人的房间」面板、把链接填好（等人点「加入」），
 *   回答 started；老网页不认、回答 unsupported 时主进程照旧先问要不要加入
 */
export type PagePrompt =
  | { id: number; kind: "confirm"; texts: { zh: PromptTexts; en: PromptTexts } }
  | { id: number; kind: "update-check" }
  | { id: number; kind: "join"; url: string };

/**
 * 网页的回答：confirmed / canceled 是确认弹窗点了哪个；started 是已经开始检查更新；
 * unsupported 是网页不认这种请求，主进程退回系统对话框
 */
export type PagePromptResult = "confirmed" | "canceled" | "started" | "unsupported";
export const PAGE_PROMPT_RESULTS: readonly PagePromptResult[] = [
  "confirmed",
  "canceled",
  "started",
  "unsupported",
];

/**
 * 窗口连的本机 Hive 是哪来的。appVersion 是桌面端自己的版本：网页拿它和 Server 的版本比，看谁落后。
 * owned：桌面端自己起的，用 dataDir 里的数据；devFallback 表示本来该连开发版（pnpm dev），
 *   等了 waitedMs 没等到，才换了个端口自己起；
 * connected：连上本机已经在跑的（dev：pnpm dev 起的；state / port：hive start 或别的桌面端起的）。
 *   dataDir 给升级命令里的 --data-dir；takeover 只在 Server 比客户端旧时才有（见 version-skew.ts）
 */
export type ServerInfo =
  | {
      kind: "owned";
      /** 主目录写成 ~ */
      dataDir: string;
      port: number;
      appVersion: string;
      devFallback?: { port: number; repo?: string; waitedMs: number };
    }
  | {
      kind: "connected";
      origin: string;
      via: "state" | "port" | "dev";
      repo?: string;
      appVersion: string;
      dataDir: string;
      takeover?: TakeoverView;
      /** 终端的 hive autostart 开着：下次登录还会拉起 CLI 的 Server（升级命令要带上重新开自启） */
      cliAutostart?: boolean;
    };

export type RemoteServerView = {
  origin: string;
  host: string;
  url: string;
  lastOpenedAt: string;
  /** 对方页面现在开着（单独的窗口，或嵌在主窗口里）：房间是新汇报的，不是上次记下的 */
  open: boolean;
  /** 开着单独的窗口（侧栏标签上的小圆点只标这个）。一直带着：老版本桌面端没有这一项，网页按 open 当窗口 */
  window: boolean;
  /** 正显示在主窗口右边 */
  shown?: boolean;
  /** 正显示在主窗口右边时，显示的是哪个房间（对方页面地址里的；停在登录页这类时没有） */
  shownRoom?: string;
  /** 当前页面不支持会话汇报。仅内存有效，刷新后重新判断。 */
  legacySession?: LegacySession;
  /** 对方 Hive 的名字（对方页面汇报的）；没有就只显示地址 */
  name?: string;
  /** 对方页面上次汇报的房间（你去过的、有访客身份的）：窗口没开时是上次的 */
  rooms: RemoteRoomView[];
  /** 上次汇报的时间；窗口没开着时侧栏标出这是什么时候的数 */
  reportedAt?: string;
  /** 客户端替这台服务器的页面弹系统通知（侧栏菜单里能关）。一直带着：老版本桌面端没有，网页就不给这个菜单项 */
  notify: boolean;
};

export type JoinRequest =
  { kind: "room" } | { kind: "agent"; server: string; roomId: string; name: string; token: string };

/**
 * 嵌着的对方页面点了「带入我的 Agent」，交给本机页面的：哪台服务器、哪个房间，和只用来显示的几样
 * （房间名、你在那边的名字和期限是对方页面说的，见 BringAgentAsk；serverName 是对方页面汇报过的 Hive 名字）
 */
export type BringAgentRequest = BringAgentAsk & {
  origin: string;
  host: string;
  serverName?: string;
};

/** 一个面板加入别人的房间：数据形状和查、加入的逻辑在 remote-join-core.ts（本机 Hive 那边有同一份） */
export type {
  JoinError,
  JoinErrorCode,
  JoinIdentity,
  JoinInspectView,
  JoinRunRequest,
  JoinRunResult,
} from "./remote-join-core.js";

/**
 * 网页「检查更新」的结果：available=有新版（详情照常从 updateChanged 推过去）；latest=已是最新；
 * failed=没查成（断网、GitHub 限流）；disabled=这个版本不检查更新（开发版）
 */
export type UpdateCheckNowResult = {
  status: "available" | "latest" | "failed" | "disabled";
  currentVersion: string;
  /** 没查成时走的是哪种代理（地址已打码） */
  proxy?: ProxyView;
  /** 没查成是因为被 GitHub 限流（改从网页查也没查到） */
  reason?: "rate-limited";
  /** 被限流时几点以后能再查（本机时间，毫秒）；GitHub 没给就没有 */
  retryAt?: number;
};

/** 交给网页的等待状态：waiting=等这些 Agent 做完就重启；timeout=等到上限还没做完，等人再决定 */
export type RestartWait =
  { phase: "waiting"; agents: string[] } | { phase: "timeout"; agents: string[] };

/**
 * 网页「重启以更新」带的选择：check=先看有没有 Agent 在忙（没有就直接重启）；
 * wait=等它们做完再重启（超时后再选一次就是再等一轮）；now=立即重启，中断正在执行的任务
 */
export type RestartChoice = "check" | "wait" | "now";
export const RESTART_CHOICES: readonly RestartChoice[] = ["check", "wait", "now"];

export type RestartResult =
  | { status: "restarting" }
  /** 有 Agent 在忙，没有重启：等人选 wait 或 now */
  | { status: "busy"; agents: string[] }
  | { status: "waiting"; agents: string[] }
  /** 新版本还没准备好（或已经作废），没有可重启的 */
  | { status: "unavailable" };

/** 网页点新版提示里的哪个按钮 */
export type UpdateOpenTarget = "download" | "release";
export const UPDATE_OPEN_TARGETS: readonly UpdateOpenTarget[] = ["download", "release"];

/**
 * 桌面端自动更新模式：
 * - auto（默认）：自动检查，有可原地安装的新版时在后台静默下载并校验，准备好后提示重启（不重启下次退出/打开生效）；
 * - prompt：自动检查并提示有新版本，由用户手动点「下载并更新」；
 * - off：关闭自动检查和后台下载（仍可手动点击「检查更新」）。
 */
export type UpdateMode = "auto" | "prompt" | "off";
export const UPDATE_MODES: readonly UpdateMode[] = ["auto", "prompt", "off"];

/** 交给网页的自动更新设置状态 */
export type UpdateSettings = {
  /** 当前安装是否支持更新检查（开发版、SUPERHIVE_DESKTOP_UPDATE_CHECK=0 为 false） */
  supported: boolean;
  reason?: "dev" | "disabled";
  mode: UpdateMode;
  /** 当前安装位置能否原地自动下载更新（Mac 在只读 dmg / App Translocation 或无写权限时为 false） */
  canAutoDownload: boolean;
  /** supported=true 且 canAutoDownload=false 时的原因，供设置页提示 */
  autoDownloadReason?: InstallFailure;
};

export type TerminalCreateRequest = {
  /** 房间工作区目录；没有或不存在时用用户主目录。允许 ~ 开头 */
  cwd?: string | null;
  cols?: number;
  rows?: number;
};

export type TerminalCreateResult = {
  id: string;
  shell: string;
  cwd: string;
};

export type TerminalExitEvent = { id: string; exitCode: number; signal?: number };

export type TerminalSessionInfo = { id: string; shell: string; cwd: string };

export type TerminalAttachResult = TerminalSessionInfo & {
  /** 最近的输出（最多 REPLAY_BUFFER_CHARS 个字符），接回时先写进终端 */
  replay: string;
};

/** 菜单发给页面的布局操作 */
export type TerminalLayoutAction = "maximize" | "position";
export const TERMINAL_LAYOUT_ACTIONS: readonly TerminalLayoutAction[] = ["maximize", "position"];
