/**
 * 桌面端常驻后台（做法和 Docker Desktop、Ollama 这类应用一样）：
 * - 关窗口不停 Hive：macOS 本来就是这样；Windows / Linux 关窗口后缩到托盘（屏幕角落的小图标），Hive 照常跑；
 * - 真要退出时（Cmd+Q、菜单或托盘里的「退出」），如果 Hive 归桌面端管、退出会让东西断掉，先说清后果再退：
 *   「退出后 Hive 会停止：3 个本机 Agent 下线、2 个飞书 / 微信连接断开」，可以选「只关窗口，留在后台」。
 *
 * 为什么不做成「退出桌面端、Hive 还在跑」：Hive 的程序文件在客户端的安装包里，客户端升级时要替换安装包——
 * Windows 上正在运行的文件替换不了，Mac 上旧包被挪走后还在跑的 Hive 用的是已经删掉的文件。所以用
 * 「常驻后台 + 登录后自动打开（login-item.ts）」达到同样的效果：没有明确退出，Hive 就一直在。
 *
 * 这里只有不碰 Electron 的判断和文案，方便单测；托盘、窗口、退出流程在 main.ts。
 */
import { text, type Lang, type TextKey } from "./texts.js";
import type { TakeoverBlocker } from "./version-skew.js";

/**
 * 为什么退出：user=人点了退出（Cmd+Q、菜单、托盘）；update=「重启以更新」；
 * system=关机、注销（不能拦，拦了系统会提示「SuperHive 阻止了注销」）
 */
export type QuitReason = "user" | "update" | "system";

/** 关机、注销的标记多久内算数：系统真要关机时很快就会让应用退出；过了还没退，多半是关机被取消了 */
export const SYSTEM_QUIT_WINDOW_MS = 30_000;

/**
 * 现在这次退出按什么算：关机、注销的标记只认 SYSTEM_QUIT_WINDOW_MS 以内的。关机被别的程序拦下、或人自己取消了，
 * SuperHive 没退出，之后人按 ⌘Q 时还按 system 算就会不问直接停掉 Hive
 */
export function currentQuitReason(
  reason: QuitReason,
  systemAt: number | undefined,
  now: number,
): QuitReason {
  if (reason !== "system") return reason;
  return systemAt !== undefined && now - systemAt <= SYSTEM_QUIT_WINDOW_MS ? "system" : "user";
}

/** 退出会让哪些东西断掉；查不到的是 undefined（GET /api/local/stop-impact） */
export type QuitImpact = {
  /** 在运行的本机 Agent 数 */
  localAgents?: number | undefined;
  /** 飞书 / 微信连接数 */
  imConnections?: number | undefined;
  /** hive join 接进来的 Agent 数（多半在别的电脑上；本机终端里手动 join 的也算，本机 Agent 不算） */
  otherAgents?: number | undefined;
  /** 手机、别的电脑上开着这个 Hive 页面的设备数 */
  remoteDevices?: number | undefined;
  /** 还会到点执行的定时任务数 */
  schedules?: number | undefined;
};

/** 向本机 Hive 查退出会断掉什么（GET /api/local/stop-impact）；查不到的项是 undefined */
export async function readStopImpact(
  get: (pathname: string) => Promise<unknown>,
): Promise<QuitImpact> {
  const body = (await get("/api/local/stop-impact")) as
    Record<keyof QuitImpact, unknown> | undefined;
  const count = (key: keyof QuitImpact) =>
    typeof body?.[key] === "number" ? (body[key] as number) : undefined;
  return {
    localAgents: count("localAgents"),
    imConnections: count("imConnections"),
    otherAgents: count("otherAgents"),
    remoteDevices: count("remoteDevices"),
    schedules: count("schedules"),
  };
}

const IMPACT_KEYS = [
  "localAgents",
  "imConnections",
  "otherAgents",
  "remoteDevices",
  "schedules",
] as const satisfies readonly (keyof QuitImpact)[];

/**
 * 退出前要不要先问：只有 Hive 是桌面端自己起的（退出会停掉它）、人主动退出、有东西会断（或者查不到）时才问。
 * 连着别人起的 Hive（hive start）时退出不会停它，不问；更新重启、关机注销也不问。
 * 「有东西会断」不只是本机的：别的电脑接进来的 Agent、手机上开着的页面、定时任务都算（mac mini 当主机的用法）
 */
export function needsQuitConfirm(input: {
  owned: boolean;
  reason: QuitReason;
  impact: QuitImpact;
}): boolean {
  if (!input.owned || input.reason !== "user") return false;
  return IMPACT_KEYS.some((key) => {
    const count = input.impact[key];
    return count === undefined || count > 0;
  });
}

export type QuitPromptTexts = {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
};

/** 每一项怎么说：一个、几个、查不到 */
const IMPACT_TEXTS = {
  localAgents: ["quitImpactAgent", "quitImpactAgents", "quitImpactAgentsUnknown"],
  imConnections: ["quitImpactIm", "quitImpactIms", "quitImpactImUnknown"],
  otherAgents: ["quitImpactOtherAgent", "quitImpactOtherAgents", "quitImpactOtherAgentsUnknown"],
  remoteDevices: ["quitImpactDevice", "quitImpactDevices", "quitImpactDevicesUnknown"],
  schedules: ["quitImpactSchedule", "quitImpactSchedules", "quitImpactSchedulesUnknown"],
} as const satisfies Record<keyof QuitImpact, readonly [TextKey, TextKey, TextKey]>;

/** 「退出后 Hive 会停止」的一份文案：说清会断掉什么、怎么留在后台 */
export function quitPromptTexts(lang: Lang, impact: QuitImpact): QuitPromptTexts {
  const parts: string[] = [];
  for (const key of IMPACT_KEYS) {
    const count = impact[key];
    const [one, many, unknown] = IMPACT_TEXTS[key];
    if (count === undefined) parts.push(text(lang, unknown));
    else if (count > 0) parts.push(text(lang, count === 1 ? one : many, { count: String(count) }));
  }
  const list = parts.join(lang === "zh" ? "，" : ", ");
  return {
    title: text(lang, "quitConfirmTitle"),
    message: text(lang, "quitConfirmDetail", { impact: list }),
    confirmLabel: text(lang, "quitConfirm"),
    cancelLabel: text(lang, "quitStayInBackground"),
  };
}

/** 托盘里写的 Hive 状态 */
export type TrayHive = "owned" | "connected" | "starting" | "stopped";

export type TrayItem =
  | { id: "open" | "quit" | "autostart" | "updateHive"; label: string; checked?: boolean }
  | { id: "status"; label: string }
  | { id: "separator" };

/**
 * 托盘（macOS 是菜单栏）图标的菜单：打开窗口、Hive 现在的状态、登录后自动打开、退出。
 * autostart 为 undefined 时（开发版、测试实例）不显示那一项。
 * behind：连着的 Hive 比客户端旧（版本偏差）——托盘是客户端自己画的，老版本 Server 发的网页里没有版本偏差提示，
 * 在这里也写一行，给「更新 Hive…」
 */
export function trayMenuItems(
  lang: Lang,
  state: {
    hive: TrayHive;
    autostart?: boolean | undefined;
    behind?: { server: string; app: string } | undefined;
  },
): TrayItem[] {
  const status: Record<TrayHive, Parameters<typeof text>[1]> = {
    owned: "trayHiveOwned",
    connected: "trayHiveConnected",
    starting: "trayHiveStarting",
    stopped: "trayHiveStopped",
  };
  const behind = state.hive === "connected" ? state.behind : undefined;
  return [
    { id: "open", label: text(lang, "trayOpen") },
    { id: "separator" },
    { id: "status", label: text(lang, status[state.hive]) },
    ...(behind
      ? [
          { id: "status" as const, label: text(lang, "trayHiveBehind", behind) },
          { id: "updateHive" as const, label: text(lang, "trayUpdateHive") },
        ]
      : []),
    ...(state.autostart === undefined
      ? []
      : [
          { id: "separator" as const },
          {
            id: "autostart" as const,
            label: text(lang, "trayAutostart"),
            checked: state.autostart,
          },
        ]),
    { id: "separator" },
    { id: "quit", label: text(lang, "trayQuit") },
  ];
}

/** 第一次缩到托盘时提示一句「还在后台运行」（之后不再提示）；只有 Windows / Linux 关窗口会缩到托盘 */
export function backgroundNotice(
  lang: Lang,
  platform: NodeJS.Platform,
): { title: string; body: string } {
  return {
    title: text(lang, "backgroundNoticeTitle"),
    body: text(lang, platform === "win32" ? "backgroundNoticeBodyWin" : "backgroundNoticeBody"),
  };
}

/** 不能换成自带 Server 的原因（version-skew.ts 的 TakeoverBlocker）对应的一句话 */
const BLOCKER_TEXTS = {
  dev: "updateHiveBlockedDev",
  "no-token": "updateHiveBlockedNoToken",
  "custom-config": "updateHiveBlockedCustom",
  "server-newer": "updateHiveBlockedNewer",
  "no-handover": "updateHiveBlockedNoHandover",
  "cli-autostart": "updateHiveBlockedCliAutostart",
  systemd: "updateHiveBlockedSystemd",
} as const satisfies Record<TakeoverBlocker, TextKey>;

/** 托盘里点「更新 Hive…」、能换成自带的：确认框说清换完的样子 */
export function updateHiveConfirmTexts(
  lang: Lang,
  input: {
    server: string | undefined;
    app: string;
    handover: boolean;
    /** 终端开着 hive autostart（换完关掉，改由客户端负责） */
    cliAutostart: boolean;
    /** 能登记登录后自动打开（换的同时打开） */
    loginItem: boolean;
  },
): QuitPromptTexts {
  const lines = [
    text(lang, input.handover ? "updateHiveDetailHandover" : "updateHiveDetail", {
      server: input.server ?? "",
      app: input.app,
    }),
    text(lang, "updateHiveOwned"),
  ];
  if (input.cliAutostart) lines.push(text(lang, "updateHiveCliAutostart"));
  else if (input.loginItem) lines.push(text(lang, "updateHiveLoginItem"));
  return {
    title: text(lang, "updateHiveTitle", { app: input.app }),
    message: lines.join("\n"),
    confirmLabel: text(lang, "updateHiveConfirm"),
    cancelLabel: text(lang, "cancel"),
  };
}

/**
 * 托盘里点「更新 Hive…」、换不了：说为什么，给终端里的命令。客户端不知道 Server 是 npx 起的还是全局装的，
 * 两种都写；终端开着 hive autostart 的给三步（先让自启改用全局安装的，再换代重启）
 */
export function updateHiveBlockedText(
  lang: Lang,
  input: { reason: TakeoverBlocker; cliAutostart: boolean; dataDir?: string | undefined },
): string {
  const suffix = input.dataDir ? ` --data-dir ${quoteArg(input.dataDir)}` : "";
  // systemd 拉起的：先用新版重新开一次自启（改好 KillMode），再换代重启
  const commands =
    input.cliAutostart || input.reason === "systemd"
      ? text(lang, "updateHiveStepsAutostart", {
          autostart: `hive autostart on${suffix}`,
          restart: `hive restart${suffix}`,
        })
      : text(lang, "updateHiveSteps", {
          npx: `npx superhive@latest restart${suffix}`,
          global: `hive update${suffix}`,
        });
  const reason = text(lang, BLOCKER_TEXTS[input.reason]);
  // 不比客户端旧：没什么要升级的；开发版由开发环境管，npx / hive update 都不对
  return input.reason === "server-newer" || input.reason === "dev"
    ? reason
    : `${reason}\n\n${commands}`;
}

/** 命令行里的一个参数：带空格、引号的加双引号（给人复制用） */
function quoteArg(value: string): string {
  return /^[\w@%+=:,./~\\-]+$/.test(value) ? value : `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}
