/**
 * 桌面端（Electron）经 preload 暴露的能力。只在 SuperHive 桌面端、并且页面是本机 Hive 时才有；
 * 浏览器里打开（包括局域网、远程访问）时 window.superhiveDesktop 不存在，终端入口完全不出现。
 */
export type DesktopTerminalCreateResult = { id: string; shell: string; cwd: string };
export type DesktopTerminalExit = { id: string; exitCode: number; signal?: number };
export type DesktopTerminalSession = { id: string; shell: string; cwd: string };
export type DesktopTerminalAttach = DesktopTerminalSession & { replay: string };
export type DesktopTerminalLayoutAction = "maximize" | "position";

export type DesktopTerminalApi = {
  create(request: {
    cwd?: string | null;
    cols?: number;
    rows?: number;
  }): Promise<DesktopTerminalCreateResult>;
  write(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;
  kill(id: string): void;
  onData(listener: (id: string, data: string) => void): () => void;
  onExit(listener: (event: DesktopTerminalExit) => void): () => void;
  onNewRequest(listener: () => void): () => void;
  /** 页面刷新后这个窗口里还在跑的终端（老版本桌面端没有，刷新就会结束终端） */
  list?(): Promise<DesktopTerminalSession[]>;
  /** 接回一个终端，拿到最近的输出用来回放；已经没了时是 null */
  attach?(id: string): Promise<DesktopTerminalAttach | null>;
  /** 菜单「最大化 / 还原终端」「终端移到右侧 / 底部」（老版本桌面端没有） */
  onLayoutRequest?(listener: (action: DesktopTerminalLayoutAction) => void): () => void;
};

export type DesktopTitlebarAppearance = {
  height: number;
  color: string;
  symbolColor: string;
  inactiveSymbolColor: string;
  /** 弹窗遮罩盖住右上角时那块的颜色（只在 Windows / Linux 的弹窗打开时有）；老版本桌面端不认，照常用 color */
  scrim?: string;
};

/** 系统标题栏去掉后，网页把顶栏高度和主题颜色同步给窗口（老版本桌面端没有这一项） */
export type DesktopTitlebarApi = {
  mode: "mac" | "overlay" | "native";
  setAppearance(appearance: DesktopTitlebarAppearance): void;
};

/** 系统选文件窗口选中的一个文件；data 不在时表示超出上传上限没读，skipped 说明原因 */
export type DesktopPickedFile = {
  name: string;
  type: string;
  size: number;
  data?: Uint8Array;
  skipped?: "too-large" | "total" | "count";
};

/** 输入框「添加附件」：系统选文件窗口默认打开房间工作区（起始目录由桌面端自己向 Hive 查，网页只给房间 ID） */
export type DesktopFilesApi = {
  pick(request: {
    roomId?: string | null;
    multiple?: boolean;
  }): Promise<{ canceled: boolean; files: DesktopPickedFile[] }>;
};

/** 工作区、工作目录的「选择文件夹…」：打开系统选文件夹窗口（访达 / 资源管理器），选中返回绝对路径 */
export type DesktopFoldersApi = {
  pick(request: { defaultPath?: string | null }): Promise<{ canceled: boolean; path?: string }>;
};

/** 桌面端查到的新版（只有展示用的信息，没有链接） */
export type DesktopUpdateInfo = {
  version: string;
  currentVersion: string;
  publishedAt?: string;
  /** 发布说明摘要，一条里中英文用「 / 」隔开 */
  notes: string[];
  assetName: string;
  assetSize: number;
  /** 应用内更新的状态（老版本桌面端没有，只能下载安装包） */
  install?: DesktopInstallView;
};

/** 不能直接更新 / 更新失败的原因 */
export type DesktopInstallFailure =
  | "no-package"
  | "not-installed"
  | "translocated"
  | "read-only"
  | "not-writable"
  | "network"
  /** 连不上代理服务器（按底栏「网络代理」走的；老版本桌面端没有这一项） */
  | "proxy"
  | "checksum"
  | "bad-package"
  | "unknown";

/** 检查、下载更新走的是哪种代理（地址已打码）；system=跟随系统，env=启动 Hive 的环境变量，manual=手填，none=直连 */
export type DesktopProxyView = {
  source: "system" | "env" | "manual" | "none";
  url?: string;
  /** 带账号密码的 SOCKS 代理：桌面端下载用不了 */
  socksAuth?: true;
};

export type DesktopInstallState =
  | { phase: "idle" }
  /**
   * total 为 0 表示不知道总大小（老版本桌面端的 Windows 不报进度）；bytesPerSecond 是最近几秒的平均速度；
   * cancelable=能不能取消（老版本桌面端没有这两项）；
   * stalled=网络卡住了：好几秒没收到数据，或者连接断了正在等着重试（接着下），收到数据就去掉（老版本桌面端没有）；
   * 没数据时 bytesPerSecond 会降到 0；
   * fallback=自己下载没走通，改用系统自带的下载方式（Windows 的 Squirrel，只认系统代理）：没有进度、不能取消；
   * auto=由自动更新模式在后台静默发起（下载中和失败时不自动弹打扰卡片）
   */
  | {
      phase: "downloading";
      received: number;
      total: number;
      bytesPerSecond?: number;
      cancelable?: boolean;
      stalled?: true;
      fallback?: true;
      auto?: true;
    }
  /** cancelable=false：Windows 在装，不能中断 */
  | { phase: "verifying"; cancelable?: boolean; auto?: true }
  | { phase: "ready"; auto?: true }
  /** 网络、代理问题失败时带上当时走的代理；fallback=也改用系统自带的下载方式试过，同样没成功；auto=后台自动下载失败 */
  | {
      phase: "failed";
      reason: DesktopInstallFailure;
      proxy?: DesktopProxyView;
      fallback?: true;
      auto?: true;
    };

/**
 * 已下载好、点了「重启以更新」但有本机 Agent 在执行任务：waiting=在等它们做完，做完自动重启；
 * timeout=等到 30 分钟上限还没做完，等人再决定（老版本桌面端没有这一项）
 */
export type DesktopRestartWait =
  { phase: "waiting"; agents: string[] } | { phase: "timeout"; agents: string[] };

export type DesktopInstallView = {
  available: boolean;
  reason?: DesktopInstallFailure;
  size: number;
  state: DesktopInstallState;
  restart?: DesktopRestartWait;
};

/**
 * 「重启以更新」带的选择：check=先看有没有本机 Agent 在执行任务，没有就直接重启；
 * wait=等它们做完再重启（超时后再选一次是再等一轮）；now=立即重启，中断正在执行的任务
 */
export type DesktopRestartChoice = "check" | "wait" | "now";

/** busy=有 Agent 在忙、没有重启，等人选；unavailable=新版本还没准备好 */
export type DesktopRestartResult =
  | { status: "restarting" }
  | { status: "busy"; agents: string[] }
  | { status: "waiting"; agents: string[] }
  | { status: "unavailable" };

/** 「检查更新」的结果：有新版时详情照常从 onChange 推过来 */
export type DesktopUpdateCheckResult = {
  /** available=有新版；latest=已是最新；failed=没查成（断网、限流）；disabled=这个版本不检查（开发版） */
  status: "available" | "latest" | "failed" | "disabled";
  currentVersion: string;
  /** 没查成时走的是哪种代理 */
  proxy?: DesktopProxyView;
  /** 没查成是因为被 GitHub 限流（老版本桌面端不给） */
  reason?: "rate-limited";
  /** 被限流时几点以后能再查（本机时间，毫秒）；GitHub 没给就没有 */
  retryAt?: number;
};

/** 自动更新模式：auto=后台静默下载、重启或退出/打开时安装；prompt=仅检查并提示；off=关闭自动检查 */
export type DesktopUpdateMode = "auto" | "prompt" | "off";

/** 桌面端自动更新设置状态（和 apps/desktop/src/ipc-contract.ts 的 UpdateSettings 一致） */
export type DesktopUpdateSettings = {
  supported: boolean;
  reason?: "dev" | "disabled";
  mode: DesktopUpdateMode;
  canAutoDownload: boolean;
  autoDownloadReason?: DesktopInstallFailure;
};

/** 新版提示：打开下载地址或发布页时网页只说打开哪个，地址由桌面端自己取 */
export type DesktopUpdatesApi = {
  get(): Promise<DesktopUpdateInfo | null>;
  open(target: "download" | "release"): Promise<boolean>;
  dismiss(version: string): Promise<boolean>;
  onChange(listener: (info: DesktopUpdateInfo | null) => void): () => void;
  /** 「下载并更新」（老版本桌面端没有） */
  install?(version: string): Promise<boolean>;
  /** 「取消」下载，回到「有新版本」（老版本桌面端没有，不显示取消） */
  cancel?(): Promise<boolean>;
  /** 「重启以更新」（老版本桌面端没有；也不认选择，直接重启并返回 true） */
  restart?(choice?: DesktopRestartChoice): Promise<boolean | DesktopRestartResult>;
  /** 取消「等任务做完再重启」（老版本桌面端没有） */
  cancelRestart?(): Promise<boolean>;
  /** 状态栏「检查更新」：马上查一次，不弹系统对话框（老版本桌面端没有，不显示这个按钮） */
  checkNow?(): Promise<DesktopUpdateCheckResult>;
  /** 客户端更新后还没看过的那一版，右下角出「已更新到 x」；没有是 null（老版本桌面端没有这两项） */
  whatsNew?(): Promise<string | null>;
  /** 「已更新到 x」看过了（点 × 或展开） */
  seenWhatsNew?(version: string): Promise<boolean>;
  /** 自动更新模式设置（老版本桌面端没有这三项，设置页与状态栏隐藏自动更新模式选择） */
  getSettings?(): Promise<DesktopUpdateSettings>;
  setMode?(mode: DesktopUpdateMode): Promise<DesktopUpdateSettings>;
  onSettingsChange?(listener: (settings: DesktopUpdateSettings) => void): () => void;
};

/** 远程房间子会话的状态枚举（见 apps/desktop/src/remote-rooms.ts 的 REMOTE_SESSION_STATUSES） */
export type DesktopRemoteSessionStatus =
  | "question"
  | "approval"
  | "decide"
  | "running"
  | "cancelling"
  | "queued"
  | "busy"
  | "failed"
  | "unknown";

/** 别人房间里的一个子会话摘要 */
export type DesktopRemoteSession = {
  id: string;
  title: string;
  archived: boolean;
  firstSeq: number;
  latestSeq: number;
  unread: boolean;
  current: boolean;
  status?: DesktopRemoteSessionStatus;
};

/** 别人的服务器上的一个房间：对方窗口里的页面汇报的（见 apps/desktop/src/remote-rooms.ts 的 RemoteRoomView） */
export type DesktopRemoteRoom = {
  id: string;
  /** 对方给的房间名，主进程已当纯文本清理过 */
  name: string;
  unread: boolean;
  /** 未读里有人 @ 你 */
  mention: boolean;
  /** 等你回答、需要你处理的条数 */
  attention: number;
  /** 正在执行的任务数 */
  running: number;
  /** 对方窗口里正开着的房间 */
  current: boolean;
  /**
   * 最近一条消息的时间（还没有消息的是创建时间），并进房间列表时按它和本机房间一起排；
   * 对方是旧版本网页时没有，排在本机房间后面
   */
  lastActivityAt?: string;
  /** 房间开启了子会话时才有（主对话 + 子会话摘要）；老版本或无子会话时没有 */
  sessions?: DesktopRemoteSession[];
};

/** 客户端里打开过的别人的服务器；rooms / reportedAt / name 是老版本桌面端没有的 */
export type DesktopRemoteServer = {
  origin: string;
  host: string;
  url: string;
  lastOpenedAt: string;
  /** 对方页面现在开着（单独的窗口，或嵌在主窗口里）：房间是新汇报的，不是上次记下的 */
  open: boolean;
  /** 开着单独的窗口（老版本桌面端没有这一项，open 就是窗口开着） */
  window?: boolean;
  /** 正显示在主窗口右边 */
  shown?: boolean;
  /** 正显示在主窗口右边的是哪个房间（对方页面地址里的） */
  shownRoom?: string;
  /** 旧页面不会汇报会话列表，桌面端只确认了它当前选中的房间和会话。 */
  legacySession?: { roomId: string; sessionId: string; overflow?: DesktopRemoteSession };
  /** 对方 Hive 的名字；没有就只显示地址 */
  name?: string;
  /** 对方页面上次汇报的房间；窗口没开着时是上次的 */
  rooms?: DesktopRemoteRoom[];
  /** 上次汇报的时间 */
  reportedAt?: string;
  /** 客户端替这台服务器的页面弹系统通知（侧栏菜单里能关）；老版本桌面端没有这一项，菜单里就不给开关 */
  notify?: boolean;
};

/** 菜单「加入别人的房间」或 superhive:// 链接让页面弹出的对话框 */
export type DesktopJoinRequest =
  { kind: "room" } | { kind: "agent"; server: string; roomId: string; name: string; token: string };

/**
 * 嵌着的对方页面点了「带入我的 Agent」（见 apps/desktop/src/ipc-contract.ts 的 BringAgentRequest）：
 * 哪台服务器、哪个房间；房间名、你在那边的名字和期限是对方页面说的，只用来显示
 */
export type DesktopBringAgentRequest = {
  origin: string;
  host: string;
  roomId: string;
  roomName?: string;
  serverName?: string;
  username?: string;
  /** 你在那边的期限：null 是永久有效，没有就是不知道 */
  expiresAt?: string | null;
};

/**
 * 「加入别人的房间」面板里显示的「这个链接会把你带到哪里」：桌面端从对方服务器上查的
 * （见 apps/desktop/src/ipc-contract.ts 的 JoinInspectView）。房间名、名字只当纯文本显示
 */
export type DesktopJoinView = {
  origin: string;
  host: string;
  roomId?: string;
  serverName?: string;
  identity: DesktopJoinIdentity;
  lastName?: string;
};

export type DesktopJoinIdentity =
  | {
      kind: "invite";
      state: "valid" | "expired" | "revoked" | "invalid";
      roomId?: string;
      roomName?: string;
      expiresAt?: string | null;
      /** 已经是那边的访客：multiRoom 时名字不变就把这个房间加到原来的身份上，换名字才换身份 */
      previous?: { username: string; roomId: string; multiRoom?: boolean };
    }
  | { kind: "guest"; username: string; roomId: string; expiresAt: string | null }
  | { kind: "owner" }
  /** 链接是那台 Hive 的房主登录链接：点了以后换成房主设备；previous 是现在在那边的访客名字 */
  | { kind: "ownerLogin"; previous?: { username: string } }
  | { kind: "none" }
  | { kind: "unknown"; reason: "unreachable" | "legacy" };

export type DesktopJoinErrorCode =
  | "USERNAME_TAKEN"
  | "INVALID_NAME"
  | "INVITE_INVALID"
  | "INVITE_EXPIRED"
  | "INVITE_REVOKED"
  | "GUEST_ONLY"
  | "UNREACHABLE"
  | "UNSUPPORTED"
  | "STORAGE"
  | "NOT_IN_ROOM"
  | "LOGIN_INVALID"
  | "GUEST_NAME"
  | "FAILED";

export type DesktopJoinError = { code: DesktopJoinErrorCode; message?: string };

export type DesktopJoinResult =
  | {
      status: "joined";
      openUrl: string;
      identity:
        | { kind: "guest"; username: string; roomId: string; expiresAt: string | null }
        | { kind: "owner" };
      agent?: { server: string; roomId: string; name: string; token: string };
      agentError?: DesktopJoinError;
    }
  | ({ status: "failed" } & DesktopJoinError);

/** 主窗口右边留给别人房间的那块（本机页面的 CSS 像素），见 apps/desktop/src/remote-embed.ts 的 EmbedFrame */
export type DesktopRemoteFrame = {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  /** 本机页面的弹窗、菜单、抽屉盖到这块上了：桌面端先把别人的页面藏起来 */
  obscured: boolean;
  roomsCollapsed: boolean;
  /** 右上角给系统窗口按钮让的宽度（Windows / Linux） */
  insetRight: number;
  theme: "dark" | "light";
};

/**
 * 别人的服务器：拿不到本机能力（老版本桌面端没有）。新版桌面端放在主窗口右边（show / frame），
 * 也能在单独的窗口里打开（openWindow）；老版本桌面端没有这几项，每个服务器开一个单独的窗口
 */
/**
 * 打开别人的房间以后让对方页面跳到的那一条（点了别人房间里 @ 你的提示）：桌面端打开以后交给页面
 * （apps/desktop/src/remote-embed.ts 的 remoteJumpScript，页面那头是 desktop-jump.ts）。老版本桌面端不认，只打开房间
 */
export type DesktopRemoteJump = { roomId: string; messageId: string; messageSeq?: number };

/** 打开别人的房间后切到指定子会话或弹出全部/新建会话弹窗 */
export type DesktopRemoteSessionTarget = {
  roomId: string;
  sessionId?: string;
  action?: "all" | "create";
};

export type DesktopRemoteApi = {
  list(): Promise<DesktopRemoteServer[]>;
  open(
    url: string,
    jump?: DesktopRemoteJump,
    session?: DesktopRemoteSessionTarget,
  ): Promise<boolean>;
  remove(origin: string): Promise<boolean>;
  /** 打开、关掉这台服务器的系统通知（客户端替它的页面弹的；老版本桌面端没有） */
  setNotify?(origin: string, on: boolean): Promise<boolean>;
  onChange(listener: (servers: DesktopRemoteServer[]) => void): () => void;
  onJoinRequest(listener: (request: DesktopJoinRequest) => void): () => void;
  /** 带 messageId 时打开以后让那一页跳到那一条，带 sessionId / sessionAction 时切换会话或弹出全部会话 */
  show?(
    target: {
      origin: string;
      roomId?: string;
      messageId?: string;
      messageSeq?: number;
      sessionId?: string;
      sessionAction?: "all" | "create";
    } | null,
  ): Promise<"embedded" | "window" | "local" | false>;
  frame?(frame: DesktopRemoteFrame | null): void;
  /**
   * 右边放着别人的房间时，右下角那一列在本机页面里的位置（CSS 像素，含阴影的边），没有提示时 null。
   * 有这一项说明桌面端能把那一列盖在对方页面上面（见 corner-dock.tsx；老版本桌面端没有）
   */
  dock?(rect: { x: number; y: number; width: number; height: number } | null): void;
  openWindow?(url: string): Promise<boolean>;
  onSidebarToggle?(listener: () => void): () => void;
  /**
   * 一个面板加入别人的房间（老版本桌面端没有这两项：粘贴邀请链接后照旧打开，由对方页面问名字）。
   * inspect：桌面端去对方服务器上查这个链接；join：点了「加入」，换邀请、存好身份，之后 open(openUrl) 就是已加入的状态
   */
  inspect?(url: string): Promise<unknown>;
  join?(request: {
    url: string;
    username?: string;
    agentName?: string;
    /** 「带入我的 Agent」：Agent 只进链接里的房间，这个身份进不去就回 NOT_IN_ROOM（不往他默认的房间带） */
    exactRoom?: boolean;
  }): Promise<unknown>;
  /**
   * 嵌着的对方页面点了「带入我的 Agent」：弹出选本机 Agent 的面板（老版本桌面端没有；没有 join 时也不给）。
   * 登记了桌面端才让对方页面把这件事交过来
   */
  onBringAgent?(listener: (request: unknown) => void): () => void;
};

/** 「允许局域网设备访问」开关的状态 */
export type DesktopLanState = {
  enabled: boolean;
  /** 连的是别人起的 Server（hive start）时为 false，开关不显示 */
  managed: boolean;
  /** 正在换监听地址重启 Server */
  restarting: boolean;
  /** 设置里填的「对外访问地址」（同 hive start --public-url）；没填、老版本桌面端没有这一项 */
  publicUrl?: string;
};

/** Windows 防火墙对 SuperHive.exe 的入站规则（只读检查） */
export type DesktopFirewallStatus = {
  status: "ok" | "blocked" | "missing" | "unknown";
  program: string;
};

/** 内置 Server 只听本机还是也听局域网（老版本桌面端没有，一直听局域网） */
export type DesktopLanApi = {
  get(): Promise<DesktopLanState>;
  set(enabled: boolean): Promise<DesktopLanState>;
  firewall(): Promise<DesktopFirewallStatus | null>;
  onChange(listener: (state: DesktopLanState) => void): () => void;
  /** 改「对外访问地址」，空字符串是清掉；会交接重启内置 Server（老版本桌面端没有，不显示这一项） */
  setPublicUrl?(url: string): Promise<DesktopLanState>;
};

/**
 * 换成自带 Server 的判断（和 apps/desktop/src/version-skew.ts 的 TakeoverView 一致）。
 * ok 时 handover=旧 Server 答应交接（本机 Agent 不下线）；不 ok 时 reason 说为什么（老版本桌面端没有这一项）
 */
export type DesktopTakeoverView =
  /** cliAutostart：终端开着 hive autostart，换的同时要改成由桌面端在登录后自动打开（老版本桌面端没有） */
  | { ok: true; handover: boolean; cliAutostart?: true }
  | {
      ok: false;
      reason:
        | "dev"
        | "no-token"
        | "custom-config"
        | "server-newer"
        | "no-handover"
        /** 终端开着 hive autostart，这个桌面端又接不了开机自启（开发版、测试实例） */
        | "cli-autostart"
        /** Linux：老版本 hive autostart 的 systemd 服务拉起的，换掉时 systemd 会把本机 Agent 一起结束 */
        | "systemd";
    };

/**
 * 窗口里的 Hive 是哪来的（和 apps/desktop/src/ipc-contract.ts 的 ServerInfo 一致）。
 * owned：桌面端自己起的，用 dataDir 的数据；devFallback：本来该连开发版（pnpm dev），没等到才自己起；
 * connected：连上本机已经在跑的（dev：pnpm dev；state / port：hive start 或别的桌面端）。
 * appVersion：桌面端自己的版本（老版本桌面端没有，网页据此知道它比这个 Server 旧）；
 * connected 的 dataDir 给升级命令里的 --data-dir；takeover 只在 Server 比客户端旧时才有
 */
export type DesktopServerInfo =
  | {
      kind: "owned";
      dataDir: string;
      port: number;
      appVersion?: string;
      devFallback?: { port: number; repo?: string; waitedMs: number };
    }
  | {
      kind: "connected";
      origin: string;
      via: "state" | "port" | "dev";
      repo?: string;
      appVersion?: string;
      dataDir?: string;
      takeover?: DesktopTakeoverView;
      /** 终端的 hive autostart 开着：下次登录还会拉起 CLI 的 Server（老版本桌面端没有） */
      cliAutostart?: boolean;
    };

export type DesktopServerApi = {
  info(): Promise<DesktopServerInfo | null>;
  /**
   * 连着的 Server 比客户端旧：就地换成桌面端自带的（Agent 不下线），完成后页面换成新 Server 的（老版本桌面端没有）。
   * autostart：同时打开登录后自动打开；终端的 hive autostart 开着时必须带（换完把它关掉，老版本桌面端不认这个参数）
   */
  takeover?(request?: { autostart?: boolean }): Promise<DesktopServerInfo>;
};

/**
 * 「登录电脑后自动打开 SuperHive」（和 apps/desktop/src/ipc-contract.ts 的 AutostartState 一致）。
 * supported=false：开发版、测试实例；requiresApproval：macOS 要人在系统设置 → 通用 → 登录项里允许；
 * cli：终端的 hive autostart 开着（一台电脑只留一个登录后拉起 Hive 的入口）
 */
export type DesktopAutostartState = {
  supported: boolean;
  reason?: "dev" | "isolated";
  enabled: boolean;
  requiresApproval?: boolean;
  cli: boolean;
};

/** 老版本桌面端没有这一项，设置里不显示开关 */
export type DesktopAutostartApi = {
  get(): Promise<DesktopAutostartState>;
  /** replaceCli：终端的 hive autostart 开着时先把它关掉（人确认过）；开着又没带时不改，返回的 cli 还是 true */
  set(request: { enabled: boolean; replaceCli?: boolean }): Promise<DesktopAutostartState>;
  onChange(listener: (state: DesktopAutostartState) => void): () => void;
  /** macOS：打开系统设置的「登录项」 */
  openSettings(): Promise<boolean>;
};

/**
 * 网页对桌面端请求的回答：confirmed / canceled 是确认弹窗点了哪个；started 是已经开始检查更新；
 * unsupported 是网页做不了，桌面端退回系统对话框
 */
export type DesktopPromptResult = "confirmed" | "canceled" | "started" | "unsupported";

/**
 * 桌面端要问人（superhive:// 链接要不要加入）、菜单「检查新版本…」时交给网页做，不弹系统对话框。
 * 请求的形状由网页自己校验（见 desktop-prompts.ts）；登记了桌面端才发过来，没登记的老网页由桌面端弹系统对话框
 */
export type DesktopPromptsApi = {
  onRequest(listener: (prompt: unknown) => void): () => void;
  answer(id: number, result: DesktopPromptResult): void;
};

export type DesktopBridge = {
  version: number;
  platform: string;
  terminal: DesktopTerminalApi;
  titlebar?: DesktopTitlebarApi;
  /** 网页首屏画好了，桌面端收起启动加载画面（老版本桌面端没有这一项） */
  ready?: () => void;
  /**
   * 点了页面自己弹的系统通知：让桌面端把窗口提到前面，最小化了先恢复（老版本桌面端没有这一项）。
   * 页面里的 window.focus() 在 Windows 上恢复不了最小化的窗口
   */
  showWindow?: () => void;
  /** 选附件（老版本桌面端没有这一项，照旧用 <input type=file>） */
  files?: DesktopFilesApi;
  /** 选文件夹（老版本桌面端没有这一项，照旧用页面里的目录浏览） */
  folders?: DesktopFoldersApi;
  /** 检查新版（老版本桌面端没有这一项，不显示新版提示） */
  updates?: DesktopUpdatesApi;
  /** 加入别人的房间（老版本桌面端没有这一项，只能在浏览器里打开邀请链接） */
  remote?: DesktopRemoteApi;
  /** 局域网访问开关（老版本桌面端没有这一项，不显示开关） */
  lan?: DesktopLanApi;
  /** 窗口里的 Hive 是自己起的还是连上已有的（老版本桌面端没有这一项，状态栏不写） */
  server?: DesktopServerApi;
  /** 登录电脑后自动打开（老版本桌面端没有这一项，设置里不显示） */
  autostart?: DesktopAutostartApi;
  /** 桌面端要网页弹的确认、要做的检查更新（老版本桌面端没有这一项，它自己弹系统对话框） */
  prompts?: DesktopPromptsApi;
};

declare global {
  interface Window {
    superhiveDesktop?: unknown;
  }
}

/** Electron 会给 IPC 抛出的错误加上「Error invoking remote method …: Error: 」前缀：去掉，只留主进程说的那句 */
export function ipcMessage(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "");
}

const TERMINAL_METHODS = [
  "create",
  "write",
  "resize",
  "kill",
  "onData",
  "onExit",
  "onNewRequest",
] as const;

const UPDATE_METHODS = ["get", "open", "dismiss", "onChange"] as const;
const REMOTE_METHODS = ["list", "open", "remove", "onChange", "onJoinRequest"] as const;
/** 放在主窗口右边要的几个方法：要么都有，要么都没有（老版本桌面端） */
const REMOTE_EMBED_METHODS = ["show", "frame", "openWindow", "onSidebarToggle"] as const;
/** 一个面板加入要的两个方法：要么都有，要么都没有 */
const REMOTE_JOIN_METHODS = ["inspect", "join"] as const;

const JOIN_ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const JOIN_NAME = /^[\p{L}\p{N}_.-]{1,32}$/u;
const JOIN_TOKEN = /^[A-Za-z0-9_-]{8,4096}$/;
const JOIN_ERROR_CODES: readonly DesktopJoinErrorCode[] = [
  "USERNAME_TAKEN",
  "INVALID_NAME",
  "INVITE_INVALID",
  "INVITE_EXPIRED",
  "INVITE_REVOKED",
  "GUEST_ONLY",
  "UNREACHABLE",
  "UNSUPPORTED",
  "STORAGE",
  "NOT_IN_ROOM",
  "LOGIN_INVALID",
  "GUEST_NAME",
  "FAILED",
];

function plain(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function httpOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

function sameOriginUrl(value: unknown, origin: string): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).origin === origin;
  } catch {
    return false;
  }
}

function joinExpiry(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function joinIdentity(value: unknown): DesktopJoinIdentity | undefined {
  const identity = plain(value);
  if (!identity) return undefined;
  switch (identity.kind) {
    case "owner":
    case "none":
      return { kind: identity.kind };
    case "ownerLogin": {
      const previous = plain(identity.previous);
      return {
        kind: "ownerLogin",
        ...(previous && typeof previous.username === "string" && JOIN_NAME.test(previous.username)
          ? { previous: { username: previous.username } }
          : {}),
      };
    }
    case "unknown":
      return identity.reason === "unreachable" || identity.reason === "legacy"
        ? { kind: "unknown", reason: identity.reason }
        : undefined;
    case "guest": {
      const expiresAt = joinExpiry(identity.expiresAt);
      if (
        typeof identity.username !== "string" ||
        !JOIN_NAME.test(identity.username) ||
        typeof identity.roomId !== "string" ||
        !JOIN_ROOM_ID.test(identity.roomId) ||
        expiresAt === undefined
      )
        return undefined;
      return { kind: "guest", username: identity.username, roomId: identity.roomId, expiresAt };
    }
    case "invite": {
      const state = identity.state;
      if (state !== "valid" && state !== "expired" && state !== "revoked" && state !== "invalid")
        return undefined;
      const expiresAt = joinExpiry(identity.expiresAt);
      const previous = plain(identity.previous);
      return {
        kind: "invite",
        state,
        ...(typeof identity.roomId === "string" && JOIN_ROOM_ID.test(identity.roomId)
          ? { roomId: identity.roomId }
          : {}),
        ...(typeof identity.roomName === "string" && identity.roomName
          ? { roomName: identity.roomName.slice(0, 64) }
          : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(previous &&
        typeof previous.username === "string" &&
        JOIN_NAME.test(previous.username) &&
        typeof previous.roomId === "string" &&
        JOIN_ROOM_ID.test(previous.roomId)
          ? {
              previous: {
                username: previous.username,
                roomId: previous.roomId,
                ...(previous.multiRoom === true ? { multiRoom: true } : {}),
              },
            }
          : {}),
      };
    }
    default:
      return undefined;
  }
}

/** 桌面端转来的「带入我的 Agent」再核一遍形状；服务器、房间不对就不要，只用来显示的几样不对就丢掉那一样 */
export function sanitizeBringAgentRequest(value: unknown): DesktopBringAgentRequest | undefined {
  const request = plain(value);
  if (!request || !httpOrigin(request.origin)) return undefined;
  if (typeof request.roomId !== "string" || !JOIN_ROOM_ID.test(request.roomId)) return undefined;
  const text = (input: unknown) =>
    typeof input === "string" && input.trim() ? input.trim().slice(0, 64) : undefined;
  const roomName = text(request.roomName);
  const serverName = text(request.serverName);
  const expiresAt = joinExpiry(request.expiresAt);
  return {
    origin: request.origin,
    host: new URL(request.origin).host,
    roomId: request.roomId,
    ...(roomName ? { roomName } : {}),
    ...(serverName ? { serverName } : {}),
    ...(typeof request.username === "string" && JOIN_NAME.test(request.username)
      ? { username: request.username }
      : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/** 桌面端查回来的「这个链接会把你带到哪里」再核一遍形状；不对就当没查到 */
export function sanitizeJoinView(value: unknown): DesktopJoinView | undefined {
  const view = plain(value);
  if (!view || !httpOrigin(view.origin)) return undefined;
  const identity = joinIdentity(view.identity);
  if (!identity) return undefined;
  return {
    origin: view.origin,
    host: typeof view.host === "string" && view.host ? view.host : new URL(view.origin).host,
    ...(typeof view.roomId === "string" && JOIN_ROOM_ID.test(view.roomId)
      ? { roomId: view.roomId }
      : {}),
    ...(typeof view.serverName === "string" && view.serverName
      ? { serverName: view.serverName.slice(0, 64) }
      : {}),
    identity,
    ...(typeof view.lastName === "string" && JOIN_NAME.test(view.lastName)
      ? { lastName: view.lastName }
      : {}),
  };
}

function joinError(value: unknown): DesktopJoinError {
  const error = plain(value);
  const code = JOIN_ERROR_CODES.find((known) => known === error?.code) ?? "FAILED";
  const message =
    typeof error?.message === "string" && error.message ? error.message.slice(0, 300) : undefined;
  return { code, ...(message ? { message } : {}) };
}

/** 点了「加入」后桌面端的回答再核一遍形状：不对就当失败；打开的地址必须在这个服务器上 */
export function sanitizeJoinResult(value: unknown, origin: string): DesktopJoinResult {
  const result = plain(value);
  if (result?.status !== "joined") return { status: "failed", ...joinError(result) };
  if (!sameOriginUrl(result.openUrl, origin)) return { status: "failed", code: "FAILED" };
  const identity = joinIdentity(result.identity);
  if (!identity || (identity.kind !== "guest" && identity.kind !== "owner"))
    return { status: "failed", code: "FAILED" };
  const agent = plain(result.agent);
  return {
    status: "joined",
    openUrl: result.openUrl,
    identity,
    ...(agent &&
    agent.server === origin &&
    typeof agent.roomId === "string" &&
    JOIN_ROOM_ID.test(agent.roomId) &&
    typeof agent.name === "string" &&
    JOIN_NAME.test(agent.name) &&
    typeof agent.token === "string" &&
    JOIN_TOKEN.test(agent.token)
      ? { agent: { server: origin, roomId: agent.roomId, name: agent.name, token: agent.token } }
      : {}),
    ...(result.agentError !== undefined ? { agentError: joinError(result.agentError) } : {}),
  };
}
const LAN_METHODS = ["get", "set", "firewall", "onChange"] as const;
const AUTOSTART_METHODS = ["get", "set", "onChange", "openSettings"] as const;

/**
 * 桌面端推过来的服务器列表再核一遍形状（主进程已经校验过房间字段，这里是网页这边不信任 IPC 载荷）：
 * 不是对象的条目、字段不对的房间、地址不是 http(s) 的服务器都丢掉
 */
export function sanitizeRemoteServers(value: unknown): DesktopRemoteServer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const server = item as Record<string, unknown>;
    if (typeof server.origin !== "string" || !/^https?:\/\//.test(server.origin)) return [];
    const rooms = Array.isArray(server.rooms) ? sanitizeRemoteRooms(server.rooms) : [];
    const legacy = plain(server.legacySession);
    const legacySession: DesktopRemoteServer["legacySession"] =
      server.open === true &&
      !rooms.some((room) => room.sessions) &&
      typeof legacy?.roomId === "string" &&
      rooms.some((room) => room.id === legacy.roomId) &&
      typeof legacy.sessionId === "string" &&
      REMOTE_SESSION_ID.test(legacy.sessionId)
        ? { roomId: legacy.roomId, sessionId: legacy.sessionId.toLowerCase() }
        : undefined;
    if (legacySession && legacySession.sessionId !== "main" && legacy?.overflow) {
      const overflow = sanitizeRemoteSessions([legacy.overflow])?.[0];
      if (overflow?.id === legacySession.sessionId) legacySession.overflow = overflow;
    }
    return [
      {
        origin: server.origin,
        host: typeof server.host === "string" ? server.host : server.origin,
        url: typeof server.url === "string" ? server.url : server.origin,
        lastOpenedAt: typeof server.lastOpenedAt === "string" ? server.lastOpenedAt : "",
        open: server.open === true,
        // 老版本桌面端没有 window：那时 open 就是窗口开着
        ...(server.window === true || (server.window === undefined && server.open === true)
          ? { window: true }
          : {}),
        ...(server.shown === true ? { shown: true } : {}),
        ...(legacySession ? { legacySession } : {}),
        ...(server.shown === true &&
        typeof server.shownRoom === "string" &&
        /^[A-Za-z0-9_-]{1,64}$/.test(server.shownRoom)
          ? { shownRoom: server.shownRoom }
          : {}),
        ...(typeof server.name === "string" && server.name ? { name: server.name } : {}),
        ...(rooms.length ? { rooms } : {}),
        ...(typeof server.reportedAt === "string" && !Number.isNaN(Date.parse(server.reportedAt))
          ? { reportedAt: server.reportedAt }
          : {}),
        ...(typeof server.notify === "boolean" ? { notify: server.notify } : {}),
      },
    ];
  });
}

const REMOTE_SESSION_ID =
  /^(?:main|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const REMOTE_SESSION_STATUSES = new Set<string>([
  "question",
  "approval",
  "decide",
  "running",
  "cancelling",
  "queued",
  "busy",
  "failed",
  "unknown",
]);

function sanitizeRemoteSessions(value: unknown): DesktopRemoteSession[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.length) return []; // 桌面端明确汇报了空列表
  const sessions: DesktopRemoteSession[] = [];
  const seen = new Set<string>();
  const nonNegative = (input: unknown) =>
    typeof input === "number" && Number.isSafeInteger(input) && input >= 0 ? input : 0;
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const session = item as Record<string, unknown>;
    if (typeof session.id !== "string" || !REMOTE_SESSION_ID.test(session.id)) continue;
    const id = session.id === "main" ? "main" : session.id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const title = id === "main" ? "" : typeof session.title === "string" ? session.title : "";
    const status =
      typeof session.status === "string" && REMOTE_SESSION_STATUSES.has(session.status)
        ? (session.status as DesktopRemoteSessionStatus)
        : undefined;
    sessions.push({
      id,
      title: id === "main" ? "" : title || id.slice(-6),
      archived: session.archived === true,
      firstSeq: nonNegative(session.firstSeq),
      latestSeq: nonNegative(session.latestSeq),
      unread: session.unread === true,
      current: session.current === true,
      ...(status ? { status } : {}),
    });
    if (sessions.length >= 30) break;
  }
  return sessions.length ? sessions : undefined;
}

function sanitizeRemoteRooms(value: readonly unknown[]): DesktopRemoteRoom[] {
  const rooms: DesktopRemoteRoom[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const room = item as Record<string, unknown>;
    if (
      typeof room.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(room.id) ||
      seen.has(room.id) ||
      typeof room.name !== "string" ||
      typeof room.unread !== "boolean" ||
      typeof room.mention !== "boolean" ||
      typeof room.current !== "boolean"
    )
      continue;
    const count = (input: unknown) =>
      typeof input === "number" && Number.isSafeInteger(input) && input >= 0 && input <= 999
        ? input
        : 0;
    seen.add(room.id);
    // 最近活跃的时间写得不像时间的当没报：只影响排序，房间照常列出
    const lastActivityAt =
      typeof room.lastActivityAt === "string" ? Date.parse(room.lastActivityAt) : Number.NaN;
    const sessions = sanitizeRemoteSessions(room.sessions);
    rooms.push({
      id: room.id,
      name: room.name,
      unread: room.unread,
      mention: room.mention,
      attention: count(room.attention),
      running: count(room.running),
      current: room.current,
      ...(Number.isFinite(lastActivityAt)
        ? { lastActivityAt: new Date(lastActivityAt).toISOString() }
        : {}),
      ...(sessions ? { sessions } : {}),
    });
    if (rooms.length >= 60) break;
  }
  return rooms;
}

/** 读取并校验桌面端能力；形状不对（版本不兼容、被别的脚本冒充）就当作不在桌面端 */
export function desktopBridge(
  source: unknown = globalThis.window?.superhiveDesktop,
): DesktopBridge | undefined {
  if (!source || typeof source !== "object") return undefined;
  const value = source as Partial<DesktopBridge>;
  if (value.version !== 1 || typeof value.platform !== "string") return undefined;
  const terminal = value.terminal as Partial<DesktopTerminalApi> | undefined;
  if (!terminal || TERMINAL_METHODS.some((name) => typeof terminal[name] !== "function")) {
    return undefined;
  }
  // 新加的可选能力形状不对就只去掉那一项（reattach 要 list 和 attach 都在）
  const optional = ["list", "attach", "onLayoutRequest"] as const;
  if (optional.some((name) => name in terminal && typeof terminal[name] !== "function")) {
    const cleaned: Partial<DesktopTerminalApi> = { ...terminal };
    for (const name of optional) if (typeof cleaned[name] !== "function") delete cleaned[name];
    return desktopBridge({ ...value, terminal: cleaned });
  }
  const files = value.files as Partial<DesktopFilesApi> | undefined;
  if (files !== undefined && (!files || typeof files.pick !== "function")) {
    // 选附件接口形状不对只丢掉这一项，退回网页自己的选文件
    return desktopBridge({ ...value, files: undefined });
  }
  const folders = value.folders as Partial<DesktopFoldersApi> | undefined;
  if (folders !== undefined && (!folders || typeof folders.pick !== "function")) {
    // 选文件夹接口形状不对只丢掉这一项，退回页面里的目录浏览
    return desktopBridge({ ...value, folders: undefined });
  }
  const updates = value.updates as Partial<DesktopUpdatesApi> | undefined;
  if (
    updates !== undefined &&
    (!updates || UPDATE_METHODS.some((name) => typeof updates[name] !== "function"))
  ) {
    // 新版提示接口形状不对只丢掉这一项
    return desktopBridge({ ...value, updates: undefined });
  }
  if (
    updates &&
    (["install", "restart"] as const).some(
      (name) => name in updates && typeof updates[name] !== "function",
    )
  ) {
    // 应用内更新的两个方法形状不对：只去掉它们，退回下载安装包
    const cleaned: Partial<DesktopUpdatesApi> = { ...updates };
    delete cleaned.install;
    delete cleaned.restart;
    return desktopBridge({ ...value, updates: cleaned });
  }
  if (updates && "checkNow" in updates && typeof updates.checkNow !== "function") {
    // 检查更新的方法形状不对：只去掉它，不显示「检查更新」按钮
    const cleaned: Partial<DesktopUpdatesApi> = { ...updates };
    delete cleaned.checkNow;
    return desktopBridge({ ...value, updates: cleaned });
  }
  if (updates && "cancel" in updates && typeof updates.cancel !== "function") {
    // 取消下载的方法形状不对：只去掉它，下载中不给「取消」
    const cleaned: Partial<DesktopUpdatesApi> = { ...updates };
    delete cleaned.cancel;
    return desktopBridge({ ...value, updates: cleaned });
  }
  if (updates && "cancelRestart" in updates && typeof updates.cancelRestart !== "function") {
    // 取消等待的方法形状不对：只去掉它，等待时不给「取消等待」
    const cleaned: Partial<DesktopUpdatesApi> = { ...updates };
    delete cleaned.cancelRestart;
    return desktopBridge({ ...value, updates: cleaned });
  }
  if (
    updates &&
    (["whatsNew", "seenWhatsNew"] as const).some(
      (name) => name in updates && typeof updates[name] !== "function",
    )
  ) {
    // 「已更新到 x」的两个方法形状不对：都去掉，只看 Hive 那边有没有更新
    const cleaned: Partial<DesktopUpdatesApi> = { ...updates };
    delete cleaned.whatsNew;
    delete cleaned.seenWhatsNew;
    return desktopBridge({ ...value, updates: cleaned });
  }
  const updateSettingsMethods = ["getSettings", "setMode", "onSettingsChange"] as const;
  if (
    updates &&
    updateSettingsMethods.some((name) => name in updates) &&
    updateSettingsMethods.some((name) => typeof updates[name] !== "function")
  ) {
    // 自动更新模式的三个方法要一起在：缺了或形状不对就都去掉，不显示自动更新模式选择
    const cleaned: Partial<DesktopUpdatesApi> = { ...updates };
    for (const name of updateSettingsMethods) delete cleaned[name];
    return desktopBridge({ ...value, updates: cleaned });
  }
  const remote = value.remote as Partial<DesktopRemoteApi> | undefined;
  if (
    remote !== undefined &&
    (!remote || REMOTE_METHODS.some((name) => typeof remote[name] !== "function"))
  ) {
    return desktopBridge({ ...value, remote: undefined });
  }
  if (
    remote &&
    REMOTE_EMBED_METHODS.some((name) => name in remote) &&
    REMOTE_EMBED_METHODS.some((name) => typeof remote[name] !== "function")
  ) {
    // 放在主窗口右边的几个方法要一起在：缺了或形状不对就都去掉，退回单独的窗口
    const cleaned: Partial<DesktopRemoteApi> = { ...remote };
    for (const name of REMOTE_EMBED_METHODS) delete cleaned[name];
    return desktopBridge({ ...value, remote: cleaned as DesktopRemoteApi });
  }
  if (
    remote &&
    REMOTE_JOIN_METHODS.some((name) => name in remote) &&
    REMOTE_JOIN_METHODS.some((name) => typeof remote[name] !== "function")
  ) {
    // 一个面板加入的两个方法要一起在：缺了或形状不对就都去掉，粘贴邀请链接后照旧打开
    const cleaned: Partial<DesktopRemoteApi> = { ...remote };
    for (const name of REMOTE_JOIN_METHODS) delete cleaned[name];
    return desktopBridge({ ...value, remote: cleaned as DesktopRemoteApi });
  }
  if (
    remote &&
    "onBringAgent" in remote &&
    (typeof remote.onBringAgent !== "function" || typeof remote.join !== "function")
  ) {
    // 「带入我的 Agent」要靠 join 拿凭证：没有 join、或形状不对就去掉，对方页面照旧弹它自己的对话框
    const cleaned: Partial<DesktopRemoteApi> = { ...remote };
    delete cleaned.onBringAgent;
    return desktopBridge({ ...value, remote: cleaned as DesktopRemoteApi });
  }
  const lan = value.lan as Partial<DesktopLanApi> | undefined;
  if (lan !== undefined && (!lan || LAN_METHODS.some((name) => typeof lan[name] !== "function"))) {
    return desktopBridge({ ...value, lan: undefined });
  }
  if (lan && "setPublicUrl" in lan && typeof lan.setPublicUrl !== "function") {
    // 只有改对外地址的方法形状不对：去掉它，局域网开关照常
    const cleaned: Partial<DesktopLanApi> = { ...lan };
    delete cleaned.setPublicUrl;
    return desktopBridge({ ...value, lan: cleaned });
  }
  const server = value.server as Partial<DesktopServerApi> | undefined;
  if (server !== undefined && (!server || typeof server.info !== "function")) {
    return desktopBridge({ ...value, server: undefined });
  }
  if (server && "takeover" in server && typeof server.takeover !== "function") {
    // 「换成自带 Server」的方法形状不对：只去掉它，退回给终端命令
    const cleaned: Partial<DesktopServerApi> = { ...server };
    delete cleaned.takeover;
    return desktopBridge({ ...value, server: cleaned as DesktopServerApi });
  }
  const autostart = value.autostart as Partial<DesktopAutostartApi> | undefined;
  if (
    autostart !== undefined &&
    (!autostart || AUTOSTART_METHODS.some((name) => typeof autostart[name] !== "function"))
  ) {
    // 登录后自动打开的接口形状不对：只丢掉这一项，设置里不显示开关
    return desktopBridge({ ...value, autostart: undefined });
  }
  const prompts = value.prompts as Partial<DesktopPromptsApi> | undefined;
  if (
    prompts !== undefined &&
    (!prompts || typeof prompts.onRequest !== "function" || typeof prompts.answer !== "function")
  ) {
    return desktopBridge({ ...value, prompts: undefined });
  }
  const titlebar = value.titlebar as Partial<DesktopTitlebarApi> | undefined;
  if (titlebar !== undefined && (!titlebar || typeof titlebar.setAppearance !== "function")) {
    // 标题栏接口形状不对只丢掉这一项，终端照常可用
    return { ...value, titlebar: undefined } as DesktopBridge;
  }
  return value as DesktopBridge;
}
