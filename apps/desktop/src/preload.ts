/**
 * 预加载脚本：沙箱里运行，只经 contextBridge 暴露一个很窄的 window.superhiveDesktop。
 * 只有页面来源是主进程告诉我们的本机 Hive 地址时才暴露；跳到别的地方（本来也会被拦下）什么都拿不到。
 * 地址在页面加载时同步问主进程（窗口在本机 Hive 起好之前就建出来显示加载动画，建窗口时还不知道地址）；
 * 主进程只回答自己的主窗口顶层框架，别的一律回 null。IPC 每次还会再按 senderFrame 校验一次，这里只是第一道。
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import {
  IPC,
  RESTART_CHOICES,
  TERMINAL_LAYOUT_ACTIONS,
  UPDATE_MODES,
  UPDATE_OPEN_TARGETS,
  PAGE_PROMPT_RESULTS,
  type PagePromptResult,
  type TerminalAttachResult,
  type TerminalCreateRequest,
  type TerminalCreateResult,
  type TerminalExitEvent,
  type TerminalLayoutAction,
  type TerminalSessionInfo,
  type UpdateCheckNowResult,
  type UpdateMode,
  type UpdateOpenTarget,
  type UpdateSettings,
  type BringAgentRequest,
  type JoinInspectView,
  type JoinRequest,
  type JoinRunRequest,
  type JoinRunResult,
  type RemoteServerView,
  type RestartChoice,
  type RestartResult,
  type ServerInfo,
  type AutostartRequest,
  type AutostartState,
  type TakeoverRequest,
} from "./ipc-contract.js";
import type { DesktopUpdate } from "./update-install.js";
import type { FirewallStatus, LanAccessState } from "./lan-access.js";
import type { PickFilesRequest, PickFilesResult } from "./file-picker.js";
import type { PickFolderRequest, PickFolderResult } from "./folder-picker.js";
import { applyDesktopMarks, parseTitlebarArg, setFullscreenMark } from "./titlebar-dom.js";

/** 本机页面里登记接「带入我的 Agent」的个数（见 remote.onBringAgent） */
let bringAgentListeners = 0;

function queryOrigin(): string | undefined {
  if (window.top !== window) return undefined;
  try {
    const value: unknown = ipcRenderer.sendSync(IPC.originQuery);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

const allowedOrigin = queryOrigin();

if (allowedOrigin && window.location.origin === allowedOrigin && window.top === window) {
  const titlebarMode = parseTitlebarArg(process.argv);
  let fullscreen = false;
  // 标记尽早打上（preload 跑在文档解析之前，html 元素可能还没有），免得页面先按普通网页排一遍再跳
  const mark = () => {
    const root = document.documentElement;
    if (root)
      applyDesktopMarks(root, { platform: process.platform, mode: titlebarMode, fullscreen });
    return Boolean(root);
  };
  if (!mark()) document.addEventListener("readystatechange", mark, { once: true });
  ipcRenderer.on(IPC.windowFullscreen, (_event: IpcRendererEvent, value: unknown) => {
    fullscreen = value === true;
    if (document.documentElement) setFullscreenMark(document.documentElement, fullscreen);
  });

  const api = {
    /** 网页用来判断能力的版本号，接口有不兼容的变化时加 1 */
    version: 1,
    platform: process.platform,
    /** 网页首屏画好了，收起桌面端的启动加载画面（重复调用无害） */
    ready: (): void => {
      ipcRenderer.send(IPC.appReady);
    },
    /** 点了页面自己弹的系统通知：把主窗口提到前面，最小化了先恢复（老版本桌面端没有这一项） */
    showWindow: (): void => {
      ipcRenderer.send(IPC.windowShow);
    },
    files: {
      /**
       * 打开系统选文件窗口，起始目录是这个房间绑定的工作区（主进程自己查，网页只给房间 ID）。
       * 按上传上限读回选中的文件；超限的只有名字和大小（skipped 说明原因）。
       */
      pick: (request: PickFilesRequest): Promise<PickFilesResult> =>
        ipcRenderer.invoke(IPC.pickFiles, {
          roomId: typeof request?.roomId === "string" ? request.roomId : null,
          multiple: request?.multiple !== false,
        }),
    },
    folders: {
      /**
       * 打开系统选文件夹窗口（访达 / 资源管理器），选中返回绝对路径。defaultPath 是输入框里现在填的路径，
       * 只用来决定从哪打开（允许 ~ 开头；不存在就从最近一个存在的上级打开，再不行从主目录）。
       * 老版本桌面端没有这一项，网页靠 folders?.pick 判断，没有就用页面里的目录浏览。
       */
      pick: (request: PickFolderRequest): Promise<PickFolderResult> =>
        ipcRenderer.invoke(IPC.pickFolder, {
          defaultPath: typeof request?.defaultPath === "string" ? request.defaultPath : null,
        }),
    },
    updates: {
      /** 主进程缓存的检查结果：有要提示的新版时是版本信息，否则 null（页面拿不到任何链接） */
      get: (): Promise<DesktopUpdate | null> => ipcRenderer.invoke(IPC.updateGet),
      /** 打开下载地址或发布页；地址由主进程从检查结果里取，只会是 github.com 上本仓库的 Release */
      open: (target: UpdateOpenTarget): Promise<boolean> =>
        ipcRenderer.invoke(
          IPC.updateOpen,
          UPDATE_OPEN_TARGETS.includes(target) ? target : "release",
        ),
      /** 「忽略这个版本」 */
      dismiss: (version: string): Promise<boolean> =>
        ipcRenderer.invoke(IPC.updateDismiss, String(version)),
      /** 客户端更新后还没看过的那一版（更新后右下角的「已更新到 x」）；没有是 null */
      whatsNew: (): Promise<string | null> => ipcRenderer.invoke(IPC.updateWhatsNew),
      /** 「已更新到 x」看过了（点 × 或展开） */
      seenWhatsNew: (version: string): Promise<boolean> =>
        ipcRenderer.invoke(IPC.updateWhatsNewSeen, String(version)),
      /** 「下载并更新」：在后台下载、校验、准备好新版本，进度从 onChange 推过来 */
      install: (version: string): Promise<boolean> =>
        ipcRenderer.invoke(IPC.updateInstall, String(version)),
      /** 「取消」下载：回到「有新版本」，下了一半的文件删掉；不能取消的阶段返回 false */
      cancel: (): Promise<boolean> => ipcRenderer.invoke(IPC.updateCancel),
      /**
       * 「重启以更新」：check 先看有没有本机 Agent 在执行任务（有就不重启，返回名单等人选），
       * wait 等它们做完再重启，now 立即重启。不传（老网页）时有 Agent 在忙由桌面端弹系统对话框问
       */
      restart: (choice?: RestartChoice): Promise<boolean | RestartResult> =>
        ipcRenderer.invoke(
          IPC.updateRestart,
          ...(choice !== undefined && RESTART_CHOICES.includes(choice) ? [choice] : []),
        ),
      /** 取消「等任务做完再重启」 */
      cancelRestart: (): Promise<boolean> => ipcRenderer.invoke(IPC.updateCancelRestart),
      /** 「检查更新」：马上查一次；有新版时详情照常从 onChange 推过来 */
      checkNow: (): Promise<UpdateCheckNowResult> => ipcRenderer.invoke(IPC.updateCheckNow),
      /** 自动更新模式设置：读、改、监听变化（自动下载 / 仅提示 / 关闭） */
      getSettings: (): Promise<UpdateSettings> => ipcRenderer.invoke(IPC.updateSettingsGet),
      setMode: (mode: UpdateMode): Promise<UpdateSettings> =>
        ipcRenderer.invoke(IPC.updateSettingsSet, UPDATE_MODES.includes(mode) ? mode : ""),
      onSettingsChange: (listener: (settings: UpdateSettings) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, settings: UpdateSettings) => listener(settings);
        ipcRenderer.on(IPC.updateSettingsChanged, handler);
        return () => ipcRenderer.removeListener(IPC.updateSettingsChanged, handler);
      },
      onChange: (listener: (info: DesktopUpdate | null) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, info: DesktopUpdate | null) => listener(info);
        ipcRenderer.on(IPC.updateChanged, handler);
        return () => ipcRenderer.removeListener(IPC.updateChanged, handler);
      },
    },
    remote: {
      /** 打开过的别人的服务器（最近打开的在前） */
      list: (): Promise<RemoteServerView[]> => ipcRenderer.invoke(IPC.remoteList),
      /**
       * 打开别人的邀请链接或服务器地址：本机页面报过右边那块的位置（见 frame）就放在主窗口右边，
       * 否则（老版本网页）在单独的窗口里；地址不对时返回 false
       */
      open: (
        url: string,
        /** 打开以后让对方页面跳到的那一条（点了别人房间里 @ 你的提示）；老版本桌面端没有这个参数 */
        jump?: { roomId: string; messageId: string; messageSeq?: number },
        /** 打开以后让对方页面切到指定会话或打开全部/新建会话弹窗 */
        session?: { roomId: string; sessionId?: string; action?: "all" | "create" },
      ): Promise<boolean> => {
        const jumpPayload = jump
          ? {
              roomId: String(jump.roomId),
              messageId: String(jump.messageId),
              ...(typeof jump.messageSeq === "number" ? { messageSeq: jump.messageSeq } : {}),
            }
          : undefined;
        const sessionPayload = session
          ? {
              roomId: String(session.roomId),
              ...(session.sessionId === undefined ? {} : { sessionId: String(session.sessionId) }),
              ...(session.action === "all" || session.action === "create"
                ? { action: session.action }
                : {}),
            }
          : undefined;
        if (sessionPayload)
          return ipcRenderer.invoke(IPC.remoteOpen, String(url), jumpPayload, sessionPayload);
        return jumpPayload
          ? ipcRenderer.invoke(IPC.remoteOpen, String(url), jumpPayload)
          : ipcRenderer.invoke(IPC.remoteOpen, String(url));
      },
      /**
       * 主窗口右边显示别人的这个房间（左侧栏不变），null 切回本机房间。
       * 回答 "embedded"（放在主窗口里了）、"window"（那个服务器开着单独的窗口，切过去了）、"local"，不认识的服务器 false
       */
      show: (
        target: {
          origin: string;
          roomId?: string;
          /** 打开以后让那一页跳到的那一条（点了别人房间里 @ 你的提示） */
          messageId?: string;
          messageSeq?: number;
          /** 打开以后切到指定子会话，或弹出全部/新建会话弹窗 */
          sessionId?: string;
          sessionAction?: "all" | "create";
        } | null,
      ): Promise<"embedded" | "window" | "local" | false> =>
        ipcRenderer.invoke(
          IPC.remoteShow,
          target === null
            ? null
            : {
                origin: String(target.origin),
                ...(target.roomId === undefined ? {} : { roomId: String(target.roomId) }),
                ...(target.messageId === undefined ? {} : { messageId: String(target.messageId) }),
                ...(typeof target.messageSeq === "number" ? { messageSeq: target.messageSeq } : {}),
                ...(target.sessionId === undefined ? {} : { sessionId: String(target.sessionId) }),
                ...(target.sessionAction === "all" || target.sessionAction === "create"
                  ? { sessionAction: target.sessionAction }
                  : {}),
              },
        ),
      /** 右边留给别人房间的那块的位置（本机页面的 CSS 像素）和让位要用的几项；没有了传 null */
      frame: (frame: unknown): void => {
        ipcRenderer.send(IPC.remoteFrame, frame === null ? null : frame);
      },
      /**
       * 右边放着别人的房间时，右下角那一列在本机页面里的位置（CSS 像素，含阴影的边）；没有提示时传 null。
       * 有这一项说明桌面端能把那一列盖在对方页面上面：本机页面 window.open 一个 about:blank 的
       * `superhive-corner-dock`，把那一列挪进去（见 apps/desktop/src/corner-dock.ts）
       */
      dock: (rect: unknown): void => {
        ipcRenderer.send(IPC.remoteDock, rect === null ? null : rect);
      },
      /** 右键「在新窗口打开」：在单独的窗口里打开（主窗口里嵌着的那一页收掉） */
      openWindow: (url: string): Promise<boolean> =>
        ipcRenderer.invoke(IPC.remoteOpenWindow, String(url)),
      /** 嵌着的对方页面点了「收起左侧栏」 */
      onSidebarToggle: (listener: () => void): (() => void) => {
        const handler = () => listener();
        ipcRenderer.on(IPC.remoteSidebarToggle, handler);
        return () => ipcRenderer.removeListener(IPC.remoteSidebarToggle, handler);
      },
      /** 忘掉这个服务器：关窗口、从列表删掉、清掉在它那里的访客身份 */
      remove: (origin: string): Promise<boolean> =>
        ipcRenderer.invoke(IPC.remoteRemove, String(origin)),
      /** 打开、关掉这台服务器的系统通知（客户端替它的页面弹的） */
      setNotify: (origin: string, on: boolean): Promise<boolean> =>
        ipcRenderer.invoke(IPC.remoteNotify, String(origin), on === true),
      onChange: (listener: (servers: RemoteServerView[]) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, servers: RemoteServerView[]) =>
          listener(servers);
        ipcRenderer.on(IPC.remoteChanged, handler);
        return () => ipcRenderer.removeListener(IPC.remoteChanged, handler);
      },
      /**
       * 「加入别人的房间」面板：这个邀请链接是哪台服务器、哪个房间、什么时候到期、你在那边有没有身份
       * （主进程去对方服务器上查）；不是 http(s) 地址时回 null
       */
      inspect: (url: string): Promise<JoinInspectView | null> =>
        ipcRenderer.invoke(IPC.joinInspect, String(url)),
      /** 面板里点了「加入」：换邀请、存好身份，要带 Agent 的拿到它的接入凭证；之后 open(openUrl) 就是已加入的状态 */
      join: (request: JoinRunRequest): Promise<JoinRunResult> =>
        ipcRenderer.invoke(IPC.joinRun, {
          url: String(request?.url ?? ""),
          ...(typeof request?.username === "string" ? { username: request.username } : {}),
          ...(typeof request?.agentName === "string" ? { agentName: request.agentName } : {}),
          ...(request?.exactRoom === true ? { exactRoom: true } : {}),
        }),
      /** 菜单「加入别人的房间」或 superhive:// 链接要页面弹出对应的对话框 */
      onJoinRequest: (listener: (request: JoinRequest) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, request: JoinRequest) => listener(request);
        ipcRenderer.on(IPC.joinRequest, handler);
        return () => ipcRenderer.removeListener(IPC.joinRequest, handler);
      },
      /**
       * 嵌着的对方页面点了「带入我的 Agent」：页面弹出选本机 Agent 的面板。登记了主进程才告诉对方页面交给桌面端，
       * 没登记（老网页）时对方页面照旧弹它自己的对话框
       */
      onBringAgent: (listener: (request: BringAgentRequest) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, request: BringAgentRequest) => listener(request);
        ipcRenderer.on(IPC.bringAgentRequest, handler);
        // 按登记的个数算：第一个登记时才说「接着」，最后一个退出时才说「不接了」，几处同时登记互不影响
        bringAgentListeners += 1;
        if (bringAgentListeners === 1) ipcRenderer.send(IPC.bringAgentListen, true);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          ipcRenderer.removeListener(IPC.bringAgentRequest, handler);
          bringAgentListeners -= 1;
          if (bringAgentListeners === 0) ipcRenderer.send(IPC.bringAgentListen, false);
        };
      },
    },
    lan: {
      /** 「允许局域网设备访问」现在的状态；managed=false 时连的是别人起的 Server，开关不显示 */
      get: (): Promise<LanAccessState> => ipcRenderer.invoke(IPC.lanGet),
      /** 打开 / 关上：会交接重启内置 Server（Agent 不断），完成后返回新状态 */
      set: (enabled: boolean): Promise<LanAccessState> =>
        ipcRenderer.invoke(IPC.lanSet, enabled === true),
      /**
       * 改「对外访问地址」（Tailscale Serve、Cloudflare Tunnel 的 https 地址；空字符串是清掉）：
       * 交接重启内置 Server，Agent 不断。地址不是 http(s) 时报错，不改
       */
      setPublicUrl: (url: string): Promise<LanAccessState> =>
        ipcRenderer.invoke(IPC.lanPublicUrl, String(url)),
      /** Windows 上只读查防火墙；不是 Windows 或开关关着时是 null */
      firewall: (): Promise<FirewallStatus | null> => ipcRenderer.invoke(IPC.lanFirewall),
      onChange: (listener: (state: LanAccessState) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, state: LanAccessState) => listener(state);
        ipcRenderer.on(IPC.lanChanged, handler);
        return () => ipcRenderer.removeListener(IPC.lanChanged, handler);
      },
    },
    prompts: {
      /**
       * 接主进程要网页弹的确认、要做的「检查新版本…」（不弹系统对话框）。登记了主进程才把请求交给网页，
       * 没登记（老网页）时退回系统对话框；回答用 answer 交回
       */
      onRequest: (listener: (prompt: unknown) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, prompt: unknown) => listener(prompt);
        ipcRenderer.on(IPC.promptRequest, handler);
        ipcRenderer.send(IPC.promptListen, true);
        return () => {
          ipcRenderer.removeListener(IPC.promptRequest, handler);
          ipcRenderer.send(IPC.promptListen, false);
        };
      },
      answer: (id: number, result: PagePromptResult): void => {
        ipcRenderer.send(IPC.promptAnswer, {
          id: Number(id),
          result: PAGE_PROMPT_RESULTS.includes(result) ? result : "unsupported",
        });
      },
    },
    server: {
      /** 窗口里的 Hive 是桌面端自己起的（用哪份数据）还是连上已有的；还没连上时是 null */
      info: (): Promise<ServerInfo | null> => ipcRenderer.invoke(IPC.serverInfo),
      /**
       * 连着的 Server 比客户端旧：就地换成桌面端自带的，完成后窗口里的网页换成新 Server 的。
       * autostart：同时打开登录后自动打开（终端的 hive autostart 开着时必须带，换完把它关掉）
       */
      takeover: (request?: TakeoverRequest): Promise<ServerInfo> =>
        ipcRenderer.invoke(IPC.serverTakeover, { autostart: request?.autostart === true }),
    },
    autostart: {
      /** 「登录电脑后自动打开 SuperHive」 */
      get: (): Promise<AutostartState> => ipcRenderer.invoke(IPC.autostartGet),
      /** replaceCli：终端的 hive autostart 开着时先把它关掉（人确认过） */
      set: (request: AutostartRequest): Promise<AutostartState> =>
        ipcRenderer.invoke(IPC.autostartSet, {
          enabled: request?.enabled === true,
          replaceCli: request?.replaceCli === true,
        }),
      onChange: (listener: (state: AutostartState) => void) => {
        const handler = (_event: IpcRendererEvent, state: AutostartState) => listener(state);
        ipcRenderer.on(IPC.autostartChanged, handler);
        return () => ipcRenderer.removeListener(IPC.autostartChanged, handler);
      },
      /** macOS：打开系统设置的「登录项」（要人在那里允许时） */
      openSettings: (): Promise<boolean> => ipcRenderer.invoke(IPC.autostartOpenSettings),
    },
    titlebar: {
      /** "mac"：红黄绿按钮在左上；"overlay"：系统按钮在右上；"native"：系统标题栏 */
      mode: titlebarMode,
      setAppearance: (appearance: {
        height: number;
        color: string;
        symbolColor: string;
        inactiveSymbolColor: string;
        scrim?: string;
      }): void => {
        ipcRenderer.send(IPC.titlebarAppearance, {
          height: Number(appearance?.height),
          color: String(appearance?.color),
          symbolColor: String(appearance?.symbolColor),
          inactiveSymbolColor: String(appearance?.inactiveSymbolColor),
          ...(appearance?.scrim === undefined ? {} : { scrim: String(appearance.scrim) }),
        });
      },
    },
    terminal: {
      create: (request: TerminalCreateRequest): Promise<TerminalCreateResult> =>
        ipcRenderer.invoke(IPC.terminalCreate, {
          cwd: typeof request?.cwd === "string" ? request.cwd : null,
          cols: Number(request?.cols) || undefined,
          rows: Number(request?.rows) || undefined,
        }),
      write: (id: string, data: string): void => {
        ipcRenderer.send(IPC.terminalWrite, String(id), String(data));
      },
      resize: (id: string, cols: number, rows: number): void => {
        ipcRenderer.send(IPC.terminalResize, String(id), Number(cols), Number(rows));
      },
      kill: (id: string): void => {
        ipcRenderer.send(IPC.terminalKill, String(id));
      },
      /** 页面刷新后：这个窗口里还在跑的终端 */
      list: (): Promise<TerminalSessionInfo[]> => ipcRenderer.invoke(IPC.terminalList),
      /** 接回一个终端，拿到最近的输出用来回放；终端已经没了时是 null */
      attach: (id: string): Promise<TerminalAttachResult | null> =>
        ipcRenderer.invoke(IPC.terminalAttach, String(id)),
      onData: (listener: (id: string, data: string) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, id: string, data: string) => listener(id, data);
        ipcRenderer.on(IPC.terminalData, handler);
        return () => ipcRenderer.removeListener(IPC.terminalData, handler);
      },
      onExit: (listener: (event: TerminalExitEvent) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, payload: TerminalExitEvent) => listener(payload);
        ipcRenderer.on(IPC.terminalExit, handler);
        return () => ipcRenderer.removeListener(IPC.terminalExit, handler);
      },
      /** 菜单里的「新建终端」 */
      onNewRequest: (listener: () => void): (() => void) => {
        const handler = () => listener();
        ipcRenderer.on(IPC.terminalNewRequest, handler);
        return () => ipcRenderer.removeListener(IPC.terminalNewRequest, handler);
      },
      /** 菜单里的「最大化 / 还原终端」「终端移到右侧 / 底部」 */
      onLayoutRequest: (listener: (action: TerminalLayoutAction) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, action: unknown) => {
          if (TERMINAL_LAYOUT_ACTIONS.includes(action as TerminalLayoutAction))
            listener(action as TerminalLayoutAction);
        };
        ipcRenderer.on(IPC.terminalLayoutRequest, handler);
        return () => ipcRenderer.removeListener(IPC.terminalLayoutRequest, handler);
      },
    },
  };
  contextBridge.exposeInMainWorld("superhiveDesktop", Object.freeze(api));
}
