/** 桌面端原生界面（菜单、对话框、启动页）的中英文案；网页里的文案在 apps/web 的 i18n 里 */
const texts = {
  splashStarting: { zh: "正在启动本机 Hive…", en: "Starting the local Hive…" },
  splashConnecting: { zh: "正在连接本机 Hive…", en: "Connecting to the local Hive…" },
  splashLoading: { zh: "正在打开界面…", en: "Opening SuperHive…" },
  splashWaitingDev: {
    zh: "开发版 Hive 正在重启，稍等…",
    en: "The development Hive is restarting, one moment…",
  },
  splashWaitingDevSlow: {
    zh: "pnpm dev 在编译、重启；60 秒内没起来就改用桌面端自带的 Hive",
    en: "pnpm dev is building and restarting it. If it isn't up within 60 seconds, SuperHive uses its built-in Hive",
  },
  splashSlow: {
    zh: "比平时慢一些，第一次启动要准备数据，请稍等",
    en: "Taking longer than usual — the first launch sets up your data",
  },
  splashLog: { zh: "日志：{log}", en: "Log: {log}" },
  serverStopped: {
    zh: "本机 Hive 已停止运行（退出码 {code}）。",
    en: "The local Hive stopped running (exit code {code}).",
  },
  serverStoppedTitle: { zh: "本机 Hive 已停止", en: "The local Hive was stopped" },
  serverStoppedByOther: {
    zh: "被别的程序停掉了（比如终端里运行了 hive stop），没有新的接上。",
    en: "Another program stopped it (for example, hive stop in a terminal), and nothing took over.",
  },
  serverGone: {
    zh: "它意外退出了，没有新的接上。",
    en: "It exited unexpectedly, and nothing took over.",
  },
  pageFailed: {
    zh: "界面没能加载：{reason}",
    en: "Couldn't load the app: {reason}",
  },
  startFailedTitle: { zh: "SuperHive 没能启动", en: "SuperHive couldn't start" },
  retry: { zh: "重试", en: "Retry" },
  close: { zh: "关闭", en: "Close" },
  quit: { zh: "退出", en: "Quit" },
  openLogs: { zh: "打开日志目录", en: "Open Log Folder" },
  docs: { zh: "使用文档", en: "Documentation" },
  issues: { zh: "反馈问题", en: "Report an Issue" },
  openInBrowser: { zh: "在浏览器中打开", en: "Open in Browser" },
  copyImage: { zh: "复制图片", en: "Copy Image" },
  saveImageAs: { zh: "图片另存为…", en: "Save Image As…" },
  file: { zh: "文件", en: "File" },
  edit: { zh: "编辑", en: "Edit" },
  view: { zh: "视图", en: "View" },
  window: { zh: "窗口", en: "Window" },
  help: { zh: "帮助", en: "Help" },
  pickAttachments: { zh: "添加附件", en: "Add Attachments" },
  pickFolder: { zh: "选择文件夹", en: "Choose a folder" },
  /** macOS 选文件夹窗口的确认按钮（系统默认写「打开」） */
  pickFolderButton: { zh: "选择", en: "Choose" },
  newTerminal: { zh: "新建终端", en: "New Terminal" },
  reload: { zh: "重新载入", en: "Reload" },
  forceReload: { zh: "强制重新载入", en: "Force Reload" },
  toggleDevTools: { zh: "开发者工具", en: "Toggle Developer Tools" },
  joinRemote: { zh: "加入别人的房间…", en: "Join Someone Else's Room…" },
  remoteServers: { zh: "别人的服务器", en: "Other Servers" },
  joinConfirmTitle: { zh: "加入别人的房间？", en: "Join someone else's room?" },
  joinConfirmMessage: {
    zh: "要打开 {host} 上的 {room} 吗？",
    en: "Open {room} on {host}?",
  },
  joinConfirmAnyRoom: { zh: "房间", en: "the room" },
  joinConfirmDetail: {
    zh: "服务器：{origin}\n身份：{identity}\n\n会在主窗口右边打开（左侧栏还是你自己的房间），对方拿不到这台电脑的终端和文件。只加入你认识的人发来的邀请。",
    en: "Server: {origin}\nAs: {identity}\n\nIt opens on the right side of the main window (your own rooms stay on the left), with no access to this computer's terminals or files. Only join invites from people you know.",
  },
  joinConfirmGuest: {
    zh: "访客（用邀请加入，进去后填你的名字；对方房主可以随时把你移出）",
    en: "Guest (joining with an invite; you'll enter your name next, and the owner can remove you any time)",
  },
  joinConfirmReturning: {
    zh: "之前在这台服务器上用过的身份；没有的话需要邀请",
    en: "Whatever identity you used on this server before; otherwise you'll need an invite",
  },
  joinConfirm: { zh: "加入", en: "Join" },
  cancel: { zh: "取消", en: "Cancel" },
  later: { zh: "稍后", en: "Later" },
  remoteFailed: { zh: "连不上 {host}", en: "Couldn't reach {host}" },
  remoteFailedDetail: {
    zh: "对方的 Hive 可能没开，或者不在同一个网络。",
    en: "Their Hive may be off or on a different network.",
  },
  toggleTerminalMaximized: { zh: "最大化 / 还原终端", en: "Maximize / Restore Terminal" },
  toggleTerminalPosition: {
    zh: "终端移到右侧 / 底部",
    en: "Move Terminal Right / Bottom",
  },
  checkForUpdates: { zh: "检查新版本…", en: "Check for Updates…" },
  updateAvailableTitle: {
    zh: "有新版本 {version}",
    en: "SuperHive {version} is available",
  },
  updateAvailableDetail: {
    zh: "你现在用的是 {current}。下载安装包后，Mac 上把新的 SuperHive 拖进「应用程序」替换旧的；Windows 上直接运行安装包覆盖安装（会先关掉正在运行的 SuperHive），房间、消息和设置都会保留。",
    en: "You're on {current}. On macOS, drag the new SuperHive into Applications to replace the old one; on Windows, run the installer over the current install (it closes SuperHive first). Your rooms, messages and settings are kept.",
  },
  updateAvailableInstallDetail: {
    zh: "你现在用的是 {current}。可以在后台下载并更新，下载好后点「重启以更新」，也可以等下次退出时自动换上新版本。房间、消息和设置都会保留。",
    en: "You're on {current}. SuperHive can download the update in the background. When it's ready, restart to update, or it's applied the next time you quit. Your rooms, messages and settings are kept.",
  },
  updateInstall: { zh: "下载并更新", en: "Download and Update" },
  updateReadyTitle: { zh: "新版本 {version} 已下载好", en: "SuperHive {version} is ready" },
  updateReadyDetail: {
    zh: "重启后就是新版本；现在不重启的话，下次退出时自动更新。",
    en: "Restart to use the new version. If you don't restart now, it's applied the next time you quit.",
  },
  updateRestart: { zh: "重启以更新", en: "Restart to Update" },
  updateBusyTitle: { zh: "有 Agent 正在执行任务", en: "Agents are running tasks" },
  updateBusyDetail: {
    zh: "{agents} 正在执行任务，现在重启会中断它们。可以等它们做完再自动重启，最多等 30 分钟。",
    en: "Running tasks: {agents}. Restarting now interrupts them. SuperHive can restart once they finish, waiting up to 30 minutes.",
  },
  updateWaitRestart: {
    zh: "等任务做完再重启（推荐）",
    en: "Wait for Tasks to Finish (Recommended)",
  },
  updateRestartNow: {
    zh: "立即重启，中断正在执行的任务",
    en: "Restart Now and Interrupt Tasks",
  },
  updateWaitingTitle: { zh: "正在等 Agent 做完再重启", en: "Waiting for agents to finish" },
  updateWaitingDetail: {
    zh: "{agents} 还在执行任务，做完后自动重启。",
    en: "Still running tasks: {agents}. SuperHive restarts when they finish.",
  },
  updateKeepWaiting: { zh: "继续等", en: "Keep Waiting" },
  updateStopWaiting: { zh: "取消等待", en: "Stop Waiting" },
  updateTimeoutTitle: {
    zh: "等了 30 分钟，任务还没做完",
    en: "Tasks are still running after 30 minutes",
  },
  updateTimeoutDetail: {
    zh: "{agents} 还在执行任务。可以再等 30 分钟，或者现在重启（会中断它们）。不重启的话，下次退出时换上新版本。",
    en: "Still running tasks: {agents}. Wait another 30 minutes, or restart now and interrupt them. If you don't restart, the update is applied the next time you quit.",
  },
  updateWaitMore: { zh: "再等 30 分钟", en: "Wait 30 More Minutes" },
  localAgents: { zh: "本机 Agent", en: "Local agents" },
  updateDownload: { zh: "下载", en: "Download" },
  updateLater: { zh: "以后再说", en: "Later" },
  updateNone: { zh: "已经是最新版本", en: "You're up to date" },
  updateNoneDetail: {
    zh: "SuperHive {current} 是目前最新的正式版。",
    en: "SuperHive {current} is the latest release.",
  },
  updateFailed: { zh: "没能检查新版本", en: "Couldn't check for updates" },
  updateFailedDetail: {
    zh: "连不上 GitHub，稍后再试，或者到发布页查看。",
    en: "Couldn't reach GitHub. Try again later, or check the releases page.",
  },
  updateRateLimitedDetail: {
    zh: "被 GitHub 限流了（同一网络出口查得太多），{time} 以后再查，或者到发布页查看。",
    en: "GitHub is rate-limiting this network address. Try again after {time}, or check the releases page.",
  },
  updateRateLimitedSoonDetail: {
    zh: "被 GitHub 限流了（同一网络出口查得太多），稍后再查，或者到发布页查看。",
    en: "GitHub is rate-limiting this network address. Try again later, or check the releases page.",
  },
  updateOpenReleases: { zh: "打开发布页", en: "Open Releases" },
  updateModeUnsupported: {
    zh: "当前版本不支持更改自动更新模式。",
    en: "Automatic update settings aren't available in this build.",
  },
  ok: { zh: "好", en: "OK" },
  connectedExisting: {
    zh: "已连上本机正在运行的 Hive（{origin}）。退出桌面端不会停止它。",
    en: "Connected to the Hive already running on this computer ({origin}). Quitting the app won't stop it.",
  },
  takeoverNotConnected: {
    zh: "窗口里不是连着的别的程序起的 Hive，不用换成自带的。",
    en: "The Hive in this window wasn't started by another program, so there's nothing to switch from.",
  },
  takeoverBlocked: {
    zh: "这个 Hive 带自定义配置或请不动它，没有换成自带的；请在终端里升级。",
    en: "This Hive has custom settings or can't be asked to exit, so it wasn't switched. Upgrade it from the terminal instead.",
  },
  takeoverBusy: {
    zh: "另一个程序正在启动 Hive（比如终端里的 hive restart），稍后再试。",
    en: "Another program is starting the Hive (for example, hive restart in a terminal). Try again in a moment.",
  },
  takeoverNoExit: {
    zh: "已经请正在运行的 Hive（PID {pid}）退出，但它没有及时退出，没有换成自带的；稍后再试，或先用 hive stop 停掉它。",
    en: "The running Hive (pid {pid}) was asked to shut down but did not exit in time, so nothing was switched. Try again later, or stop it with hive stop first.",
  },
  takeoverChanged: {
    zh: "正在运行的 Hive 刚换过了，没有接管；需要的话再点一次。",
    en: "The running Hive just changed, so nothing was switched. Click again if you still want to.",
  },
  takeoverLaunchFailed: {
    zh: "旧的 Hive 已经交接退出，但自带的没能起来：{reason}",
    en: "The old Hive handed over and exited, but the built-in one didn't start: {reason}",
  },
  takeoverCliAutostart: {
    zh: "终端里开着 hive autostart：要换成自带的，得同时改成由桌面端在登录后自动打开（不然下次登录又会拉起旧版）。",
    en: "hive autostart is on in the terminal. To switch, SuperHive also has to take over starting the Hive at login (otherwise the old version starts again next time you log in).",
  },
  autostartCliFailed: {
    zh: "已经换成自带的 Server，但没能关掉终端的 hive autostart（{reason}）：到 设置 →「这台电脑」→「后台运行和开机自启」里点「关掉终端的，改由桌面端负责」再试一次。",
    en: 'Switched to the built-in Server, but couldn\'t turn off hive autostart ({reason}). In Settings → This computer → Background and Startup, click "Turn Off the Terminal One and Use SuperHive" to try again.',
  },
  autostartTitle: { zh: "登录后自动打开", en: "Open at Login" },
  autostartFailed: {
    zh: "没能改「登录后自动打开」：{reason}",
    en: "Couldn't change Open at Login: {reason}",
  },
  autostartNotRegistered: {
    zh: "系统没有登记上，重启后不会自动打开（macOS 可以到「系统设置 → 通用 → 登录项」里看看）",
    en: "the system didn't register it, so it won't open after a restart (on macOS, check System Settings → General → Login Items)",
  },
  autostartNotRemoved: {
    zh: "系统里的登录项还在（到系统设置的登录项里把 SuperHive 关掉）",
    en: "the login item is still there (turn SuperHive off in the system's login items settings)",
  },
  autostartCliNotRemoved: {
    zh: "已经打开「登录后自动打开」，但没能关掉终端的 hive autostart（{reason}）：点「关掉终端的，改由桌面端负责」再试一次。",
    en: 'Open at Login is on, but hive autostart couldn\'t be turned off ({reason}). Click "Turn Off the Terminal One and Use SuperHive" to try again.',
  },
  takeoverAutostartFailed: {
    zh: "已经换成自带的 Server，但没能打开「登录后自动打开」：{reason}。可以在 设置 → 这台电脑 里再试一次。",
    en: "Switched to the built-in Server, but couldn't turn on Open at Login: {reason}. You can try again in Settings → This computer.",
  },
  takeoverAutostartFailedCli: {
    zh: "已经换成自带的 Server，但没能打开「登录后自动打开」：{reason}。终端的 hive autostart 先留着没关，下次登录会拉起命令行那份旧版 Hive；在 设置 → 这台电脑 里再打开一次，成功后会替你关掉终端那个。",
    en: "Switched to the built-in Server, but couldn't turn on Open at Login: {reason}. hive autostart in the terminal was left on, so the old command-line Hive starts next time you log in. Turn Open at Login on again in Settings → This computer; once it works, the terminal one is turned off for you.",
  },
  autostartNeedsApproval: {
    zh: "已经登记好，但 macOS 还没允许 SuperHive 在登录时打开：到「系统设置 → 通用 → 登录项」里把 SuperHive 打开，不然下次登录不会自动打开。",
    en: "It's registered, but macOS hasn't allowed SuperHive to open at login yet. Turn SuperHive on in System Settings → General → Login Items, or it won't open next time you log in.",
  },
  autostartOpenSettings: { zh: "打开系统设置", en: "Open System Settings" },
  autostartUnsupported: {
    zh: "开发版和测试实例不支持登录后自动打开。",
    en: "Open at Login isn't available in development builds or test instances.",
  },
  autostartCliOn: {
    zh: "终端里开着 hive autostart：两个都开着时，登录后谁先起来就用谁的 Hive。要改成由桌面端负责，先确认关掉终端那个。",
    en: "hive autostart is on in the terminal. With both on, whichever starts first at login provides the Hive. Confirm turning the terminal one off to let SuperHive handle it.",
  },
  autostartReplaceCli: {
    zh: "关掉终端的，改由桌面端负责",
    en: "Turn Off the Terminal One and Use SuperHive",
  },
  // ---------- 常驻后台（background.ts） ----------
  trayTooltip: { zh: "SuperHive", en: "SuperHive" },
  trayOpen: { zh: "打开 SuperHive", en: "Open SuperHive" },
  trayHiveOwned: { zh: "Hive 正在运行", en: "Hive is running" },
  trayHiveConnected: {
    zh: "已连上本机的 Hive（退出不会停止它）",
    en: "Connected to this computer's Hive (keeps running if you quit)",
  },
  trayHiveStarting: { zh: "Hive 正在启动…", en: "Hive is starting…" },
  trayHiveStopped: { zh: "Hive 没有运行", en: "Hive isn't running" },
  trayAutostart: { zh: "登录后自动打开", en: "Open at Login" },
  trayHiveBehind: {
    zh: "Hive {server} 比客户端 {app} 旧",
    en: "Hive {server} is older than the app ({app})",
  },
  trayUpdateHive: { zh: "更新 Hive…", en: "Update the Hive…" },
  updateHiveTitle: {
    zh: "换成客户端自带的 Hive {app}？",
    en: "Switch to the app's built-in Hive {app}?",
  },
  updateHiveDetailHandover: {
    zh: "会请现在的 Hive {server} 交接退出，在同一个地址上起客户端自带的 {app}，本机 Agent 不下线。",
    en: "The running Hive {server} hands over and exits, and the app's built-in {app} starts at the same address. Local agents stay online.",
  },
  updateHiveDetail: {
    zh: "会请现在的 Hive {server} 退出，在同一个地址上起客户端自带的 {app}。",
    en: "The running Hive {server} exits, and the app's built-in {app} starts at the same address.",
  },
  updateHiveOwned: {
    zh: "换完以后 Hive 归客户端管：关掉窗口照常运行，退出 SuperHive 才会停止，之后跟着客户端一起更新。",
    en: "After that, the app runs the Hive: it keeps running when you close the window, stops only when you quit SuperHive, and updates with the app.",
  },
  updateHiveCliAutostart: {
    zh: "终端里开着 hive autostart：会把它关掉，改由客户端在登录电脑后自动打开（不然下次登录又会拉起旧版）。",
    en: "hive autostart is on in the terminal: it gets turned off and SuperHive opens at login instead (otherwise the old version starts again next time you log in).",
  },
  updateHiveLoginItem: {
    zh: "同时打开「登录后自动打开」，可以在 设置 → 这台电脑 里关掉。",
    en: "Open at Login is turned on too; you can turn it off in Settings → This computer.",
  },
  updateHiveConfirm: { zh: "换成自带的", en: "Switch" },
  updateHiveFailedTitle: { zh: "更新 Hive", en: "Update the Hive" },
  updateHiveFailed: {
    zh: "没能换成自带的 Hive：{reason}",
    en: "Couldn't switch to the built-in Hive: {reason}",
  },
  updateHiveSteps: {
    zh: "在终端里升级：npx 起的运行 {npx}，全局安装的运行 {global}。",
    en: "Upgrade from a terminal: if it runs with npx, run {npx}; if it's installed globally, run {global}.",
  },
  updateHiveStepsAutostart: {
    zh: "在终端里依次运行：npm i -g superhive（全局安装最新版）→ {autostart}（让开机自启改用全局安装的）→ {restart}（换代重启，Agent 不下线）。",
    en: "Run these in a terminal, in order: npm i -g superhive (install the latest globally) → {autostart} (point autostart at it) → {restart} (restart on it; agents stay online).",
  },
  updateHiveBlockedDev: {
    zh: "这是开发版 Hive（pnpm dev），由开发环境管。",
    en: "This is a development Hive (pnpm dev), managed by the dev environment.",
  },
  updateHiveBlockedNoToken: {
    zh: "这个 Hive 是老版本起的，客户端请不动它。",
    en: "This Hive was started by an older version, so the app can't ask it to exit.",
  },
  updateHiveBlockedCustom: {
    zh: "这个 Hive 带自定义配置（端口、对外地址或关闭了本机 Agent），客户端不替你改。",
    en: "This Hive has a custom setup (port, public address, or local agents turned off), so the app won't change it for you.",
  },
  updateHiveBlockedNewer: {
    zh: "这个 Hive 不比客户端旧，不用更新。",
    en: "This Hive isn't older than the app, so there's nothing to update.",
  },
  updateHiveBlockedNoHandover: {
    zh: "这个 Hive 版本太老，不支持交接，换掉它会让在跑的本机 Agent 下线。可以等 Agent 空闲再换，或者在终端里升级。",
    en: "This Hive is too old to hand over, so replacing it would take running local agents offline. Wait until they're idle, or upgrade from a terminal.",
  },
  updateHiveBlockedCliAutostart: {
    zh: "终端里开着 hive autostart，这个客户端（开发版或测试实例）接不了开机自启，换了下次登录还是旧版。",
    en: "hive autostart is on in the terminal, and this app (a development build or test instance) can't take over starting at login, so the old version would come back next time you log in.",
  },
  updateHiveBlockedSystemd: {
    zh: "这个 Hive 是老版本的 hive autostart 用 systemd 拉起的，换掉它时 systemd 会把本机 Agent 一起停掉。新版 hive autostart on 会先把这一点改好。",
    en: "This Hive was started by systemd from an older hive autostart, so replacing it would make systemd stop the local agents too. The new hive autostart on fixes that first.",
  },
  trayQuit: { zh: "退出 SuperHive", en: "Quit SuperHive" },
  backgroundNoticeTitle: { zh: "SuperHive 还在后台运行", en: "SuperHive is still running" },
  backgroundNoticeBodyWin: {
    zh: "Hive 和本机 Agent 照常工作。点右下角托盘里的 SuperHive 图标回到窗口；要停止就在图标菜单里选「退出 SuperHive」。",
    en: "The Hive and local agents keep working. Click the SuperHive icon in the system tray to bring the window back, or choose Quit SuperHive from its menu to stop.",
  },
  backgroundNoticeBody: {
    zh: "Hive 和本机 Agent 照常工作。点托盘里的 SuperHive 图标（或再打开一次 SuperHive）回到窗口；要停止就在图标菜单里选「退出 SuperHive」。",
    en: "The Hive and local agents keep working. Click the SuperHive tray icon (or open SuperHive again) to bring the window back, or choose Quit SuperHive from its menu to stop.",
  },
  quitConfirmTitle: { zh: "退出后 Hive 会停止", en: "Quitting stops the Hive" },
  quitConfirmDetail: {
    zh: "{impact}。手机和其他电脑也连不上这台的 Hive。\n只关窗口的话，Hive 会留在后台照常运行。",
    en: "{impact}. Phones and other computers can't reach this Hive either.\nIf you just close the window, the Hive keeps running in the background.",
  },
  quitImpactAgent: { zh: "{count} 个本机 Agent 会下线", en: "{count} local agent goes offline" },
  quitImpactAgents: {
    zh: "{count} 个本机 Agent 会下线",
    en: "{count} local agents go offline",
  },
  quitImpactAgentsUnknown: { zh: "本机 Agent 会下线", en: "Local agents go offline" },
  quitImpactIm: {
    zh: "{count} 个飞书 / 微信连接会断开",
    en: "{count} Feishu / WeChat connection disconnects",
  },
  quitImpactIms: {
    zh: "{count} 个飞书 / 微信连接会断开",
    en: "{count} Feishu / WeChat connections disconnect",
  },
  quitImpactImUnknown: {
    zh: "飞书 / 微信机器人会断开",
    en: "Feishu / WeChat bots disconnect",
  },
  quitImpactOtherAgent: {
    zh: "{count} 个接进来的 Agent 会断开（hive join）",
    en: "{count} joined agent disconnects (hive join)",
  },
  quitImpactOtherAgents: {
    zh: "{count} 个接进来的 Agent 会断开（hive join）",
    en: "{count} joined agents disconnect (hive join)",
  },
  quitImpactOtherAgentsUnknown: {
    zh: "接进来的 Agent 会断开（hive join）",
    en: "Joined agents disconnect (hive join)",
  },
  quitImpactDevice: {
    zh: "{count} 台设备上开着的页面会断开",
    en: "{count} device with this Hive open disconnects",
  },
  quitImpactDevices: {
    zh: "{count} 台设备上开着的页面会断开",
    en: "{count} devices with this Hive open disconnect",
  },
  quitImpactDevicesUnknown: {
    zh: "其他设备上开着的页面会断开",
    en: "Other devices with this Hive open disconnect",
  },
  quitImpactSchedule: {
    zh: "{count} 个定时任务到点不会执行",
    en: "{count} scheduled task won't run on time",
  },
  quitImpactSchedules: {
    zh: "{count} 个定时任务到点不会执行",
    en: "{count} scheduled tasks won't run on time",
  },
  quitImpactSchedulesUnknown: {
    zh: "定时任务到点不会执行",
    en: "Scheduled tasks won't run on time",
  },
  quitConfirm: { zh: "退出并停止 Hive", en: "Quit and Stop the Hive" },
  quitStayInBackground: { zh: "只关窗口，留在后台", en: "Just Close the Window" },
} satisfies Record<string, { zh: string; en: string }>;

export type TextKey = keyof typeof texts;
export type Lang = "zh" | "en";

export function langFor(locale: string): Lang {
  return locale.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function text(lang: Lang, key: TextKey, params: Record<string, string> = {}): string {
  return texts[key][lang].replace(/\{(\w+)\}/g, (match, name: string) => params[name] ?? match);
}

/**
 * 「几点以后再查」用的本地时间：进到下一分钟（17:06:12 写 17:07，免得到了 17:06 还查不了），
 * 不是今天就带上日期
 */
export function retryTimeText(ms: number, lang: Lang, now = Date.now()): string {
  const date = new Date(Math.ceil(ms / 60_000) * 60_000);
  const locale = lang === "zh" ? "zh-CN" : "en-US";
  // 中文写 00:21、17:07，英文写 5:07 PM
  const time: Intl.DateTimeFormatOptions = {
    hour: lang === "en" ? "numeric" : "2-digit",
    minute: "2-digit",
  };
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString(locale, time)
    : date.toLocaleString(locale, { month: "short", day: "numeric", ...time });
}
