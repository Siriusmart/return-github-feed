// 必须最先加载：给 Node 24 自带 fetch 的 setTypeOfService 崩溃打补丁
import "./socket-tos-guard.js";
import { remoteJoinsDir } from "./remote-joins.js";
import { serverText } from "@superhive/protocol";
import { errorText } from "./texts.js";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { feedbackInfo } from "./feedback-info.js";
import type { FastifyRequest } from "fastify";
import { buildApp, resolveUrl } from "./app.js";
import { RuntimeCredentialStore } from "./runtime-credentials.js";
import { AgentCliManager } from "./agent-clis.js";
import { adoptLegacyBeeHome, BeeStatusProbe } from "./bee-config.js";
import { NpmUpdateManager } from "./npm-updates.js";
import { feishuDriver } from "./im/feishu.js";
import type { ImChannelDriver } from "./im/types.js";
import { lanAddresses } from "./lan-address.js";
import { shareUrlCandidates, tailscaleAddresses, TailscaleDnsName } from "./share-urls.js";
import { PublicUrlSetting, publicUrlOptions } from "./public-url-setting.js";
import { LOCAL_SECRET_FILENAME, isLauncherRequest } from "./local-access.js";
import { telemetryDir } from "./telemetry-core.js";

import type { AgentCli } from "./local-agents.js";
import { agentCliOverride, withServerPackage } from "./agent-cli-override.js";
import { holdServerLock, ServerLockBusyError, type ServerLock } from "./server-lock.js";
import { stripParentAgentSession } from "./agent-session-env.js";

// 在 Claude Code / Codex 的终端里拉起的 Server 不是那个会话的子会话：先删掉它的印记，
// 之后拉起的本机 Agent、带进别人房间的 Agent、git、npm、终端都不再带（rd-claude #12476）
stripParentAgentSession(process.env);

const host = process.env.HIVE_HOST ?? "0.0.0.0";
const port = Number.parseInt(process.env.HIVE_PORT ?? "8787", 10);
const databasePath = process.env.HIVE_DATABASE ?? path.resolve("data/hive.sqlite");
/**
 * 换代交接标记：dev supervisor 经 HIVE_HANDOVER_FILE 指定；hive restart / hive update 经
 * POST /api/local/shutdown {"handover":true} 请 Server 自己写，默认放在数据目录里。
 */
const handoverFile =
  process.env.HIVE_HANDOVER_FILE ?? path.join(path.dirname(databasePath), "agent-handover");
const staticDir = process.env.HIVE_STATIC_DIR;
const instanceId = process.env.HIVE_INSTANCE_ID;
/** 沙箱预览：不连 IM、不起本机 Agent、不跑定时任务、不动真实仓库（见 BuildAppOptions.sandbox） */
const sandbox = process.env.HIVE_SANDBOX === "1";
const wildcardHost = host === "0.0.0.0" || host === "::";
const urlHost = (value: string) => (value.includes(":") ? `[${value}]` : value);
const trimUrl = (value: string) => value.replace(/\/$/, "");
// 没配置时按当前网卡现算：换 Wi-Fi、开关手机热点后二维码和外链自动跟着变，不用重启
const detectedUrl = () =>
  `http://${urlHost(wildcardHost ? (lanAddresses()[0] ?? "localhost") : host)}:${port}`;
const configuredPublicUrl = process.env.HIVE_PUBLIC_URL;
/**
 * 对外访问地址：启动参数（HIVE_PUBLIC_URL / --public-url）优先，其次设置 → 设备里填的（数据目录的
 * public-url.json，改了马上生效）；桌面端起的 Server 由桌面端经 HIVE_PUBLIC_URL 传、不读这个文件。
 * 都没有时按网卡推算
 */
const publicUrlSetting = new PublicUrlSetting({
  ...(databasePath === ":memory:"
    ? {}
    : { file: path.join(path.dirname(databasePath), "public-url.json") }),
  ...(configuredPublicUrl ? { launch: trimUrl(configuredPublicUrl) } : {}),
  managed: process.env.HIVE_PUBLIC_URL_MANAGED === "1",
});
/** 桌面端起的 Server：/api/meta 的「运行方式」按它报（feedbackInfo），变量下面删掉以后就看不到了 */
const launchedByDesktop = process.env.HIVE_PUBLIC_URL_MANAGED === "1";
// 只给这个 Server 看：本机 Agent 继承 Server 的环境变量，Agent 里再起的开发版 Server 不该当自己是桌面端起的
delete process.env.HIVE_PUBLIC_URL_MANAGED;
const { publicUrl, publicUrlDetected } = publicUrlOptions(publicUrlSetting, detectedUrl);
/**
 * 房主发链接时可选的地址（局域网、Tailscale、对外地址）。开着 Tailscale 时在后台问一下 CLI 拿 MagicDNS 名，
 * 有超时、拿不到就只给 IP，不耽误启动；沙箱预览里不跑外部命令
 */
const tailscaleDns = sandbox ? undefined : new TailscaleDnsName();
const tailscaleUp = () => {
  if (!wildcardHost) return false;
  const found = tailscaleAddresses();
  return Boolean(found.ipv4 ?? found.ipv6);
};
const shareUrls = () =>
  shareUrlCandidates({
    port,
    wildcard: wildcardHost,
    configured: publicUrlSetting.current(),
    dnsName: tailscaleUp() ? tailscaleDns?.current() : undefined,
  });
// 网页地址：开发时网页由 Vite 提供（另一个端口），飞书卡片等外链要指向它而不是 Server
const configuredWebUrl = process.env.HIVE_WEB_URL;
const devWebPort = process.env.HIVE_DEV_WEB_PORT;
const webUrl = configuredWebUrl
  ? trimUrl(configuredWebUrl)
  : devWebPort
    ? () => resolveUrl(publicUrl).replace(/:\d+$/, `:${devWebPort}`)
    : publicUrl;
// 开发模式（tsx 直接运行 src/）默认生成仓库本地命令；构建产物（dist/）默认生成已发布的 npx 命令。
const isDevRuntime = import.meta.dirname.endsWith(`${path.sep}src`);
const agentCommandPrefix =
  process.env.HIVE_AGENT_COMMAND ?? (isDevRuntime ? "pnpm agent" : "npx --yes superhive@latest");
mkdirSync(path.dirname(databasePath), { recursive: true });

/**
 * 同一份数据只给一个 Server 用（见 server-lock.ts）：在打开 hive.sqlite、动任何东西之前拿锁，
 * 别的 Server 正在用就直接退出。进程退出时操作系统自动放锁，不用收尾。
 * 锁要一直被引用着：连接被垃圾回收时 better-sqlite3 会关掉它，锁就悄悄放开了
 */
let serverLock: ServerLock | undefined;
if (databasePath !== ":memory:") {
  try {
    serverLock = holdServerLock(path.dirname(databasePath), {
      holder: {
        pid: process.pid,
        ...(process.env.HIVE_INSTANCE_ID ? { instanceId: process.env.HIVE_INSTANCE_ID } : {}),
        startedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    if (!(error instanceof ServerLockBusyError)) throw error;
    console.error(`[hive] ${error.message}`);
    process.exit(1);
  }
}

/**
 * 本机 Agent 用同一份 superhive CLI 拉起：开发时走 tsx 运行仓库源码，打包后用同包内的 dist/cli.js，
 * 都不经过 npx，不依赖网络。HIVE_LOCAL_AGENTS=0 可整体关闭。
 */
// 开发模式下 pnpm 的 cwd 是 apps/server；本机 Agent 的默认工作目录应该是仓库根目录
if (isDevRuntime && !process.env.HIVE_LAUNCH_DIR) {
  process.env.HIVE_LAUNCH_DIR = path.resolve(import.meta.dirname, "../../..");
}

function localAgentCli(): AgentCli | undefined {
  // 桌面端等宿主自己指定怎么拉起 Agent（那里 process.execPath 不是 Node）
  const override = agentCliOverride(process.env.HIVE_LOCAL_AGENT_CLI);
  if (override) {
    return withServerPackage(override, {
      // Server 所在的 superhive：开发时是仓库里的 packages/superhive，打包后 dist/server/index.js 往上两级
      packageRoot: isDevRuntime
        ? path.resolve(import.meta.dirname, "../../../packages/superhive")
        : path.resolve(import.meta.dirname, "../.."),
      electron: Boolean(process.versions.electron),
    });
  }
  return hiveCli();
}

function hiveCli(update = false): AgentCli | undefined {
  const filename = update ? "web-update-cli" : "cli";
  if (isDevRuntime) {
    return {
      command: process.execPath,
      args: [
        "--import",
        import.meta.resolve("tsx"),
        path.resolve(import.meta.dirname, `../../../packages/superhive/src/${filename}.ts`),
      ],
    };
  }
  const cli = path.resolve(import.meta.dirname, `../${filename}.js`);
  return existsSync(cli) ? { command: process.execPath, args: [cli] } : undefined;
}
const agentCli = sandbox || process.env.HIVE_LOCAL_AGENTS === "0" ? undefined : localAgentCli();
// 内置 Bee 的状态：设置里的「Agent 运行时」列表和接入向导（装了哪些运行时）共用一份
const beeStatus = agentCli ? new BeeStatusProbe(agentCli) : undefined;
// 内置 Agent 改名前（叫 Pi 时）的数据目录挪到 ~/.superhive/bee，在设置页和 Agent 读它之前
if (!sandbox) adoptLegacyBeeHome();
// 本机 Agent 走回环地址连接，不受局域网 IP 变化影响；只监听了指定网卡时用那个地址
const loopbackHost = ["0.0.0.0", "::", "localhost", "127.0.0.1"].includes(host)
  ? "127.0.0.1"
  : host;
const localServerUrl = `http://${loopbackHost.includes(":") ? `[${loopbackHost}]` : loopbackHost}:${port}`;

// 个人微信走非官方通道：HIVE_IM_WECHAT=0 时整体不加载（网页上也不显示这个选项）
const imDrivers: Partial<Record<"feishu" | "wechat", ImChannelDriver>> = sandbox
  ? {}
  : {
      feishu: feishuDriver,
      ...(process.env.HIVE_IM_WECHAT === "0"
        ? {}
        : { wechat: (await import("./im/wechat.js")).wechatDriver }),
    };

/** 附件配额（MB）：房间总量与每个上传者的待发暂存量；未设置用默认的 1024 / 200 */
function megabytes(value: string | undefined): number | undefined {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 1024 * 1024) : undefined;
}
const roomAttachmentQuotaBytes = megabytes(process.env.HIVE_ROOM_ATTACHMENT_QUOTA_MB);
const pendingAttachmentQuotaBytes = megabytes(process.env.HIVE_PENDING_ATTACHMENT_QUOTA_MB);

/**
 * 预置房主密码：读完就从环境变量里删掉，免得传给本机 Agent 和它们拉起的命令
 * （Agent 子进程继承 Server 的环境变量）
 */
const ownerPassword = process.env.HIVE_OWNER_PASSWORD;
delete process.env.HIVE_OWNER_PASSWORD;
const trustLoopback =
  process.env.HIVE_TRUST_LOOPBACK === "1" || process.argv.includes("--trust-loopback");
delete process.env.HIVE_TRUST_LOOPBACK;
const shutdownToken = process.env.HIVE_SHUTDOWN_TOKEN;

const app = await buildApp({
  launchedByDesktop,
  ...(!sandbox && !process.versions.electron && hiveCli(true)
    ? { npmUpdates: new NpmUpdateManager(hiveCli(true)!, path.dirname(databasePath)) }
    : {}),
  databasePath,
  ...(roomAttachmentQuotaBytes ? { roomAttachmentQuotaBytes } : {}),
  ...(pendingAttachmentQuotaBytes ? { pendingAttachmentQuotaBytes } : {}),
  imDrivers,
  // 邮箱连接器（QQ 邮箱、网易邮箱、Gmail）：HIVE_MAIL=0 整体关闭
  ...(process.env.HIVE_MAIL === "0" ? {} : { mail: {} }),
  ...(sandbox
    ? { sandbox: true }
    : {
        runtimeCredentials: new RuntimeCredentialStore(),
        agentClis: new AgentCliManager(beeStatus ? { builtinBee: () => beeStatus.status() } : {}),
        remoteJoins: { dir: remoteJoinsDir() },
      }),
  imKeyPath: path.join(path.dirname(databasePath), "im-secret.key"),
  ...(databasePath === ":memory:"
    ? {}
    : { localSecretPath: path.join(path.dirname(databasePath), LOCAL_SECRET_FILENAME) }),
  ...(trustLoopback ? { trustLoopback: true } : {}),
  // 匿名使用统计：同一台电脑上的 Server、桌面端、CLI 共用 ~/.superhive/telemetry；沙箱里一律不记
  ...(sandbox ? {} : { telemetry: { dir: telemetryDir() } }),
  publicUrl,
  publicUrlDetected,
  // 沙箱预览不起本机 Agent，/api/local/* 本来就关着
  ...(sandbox ? {} : { publicUrlSetting }),
  shareUrls,
  ...(ownerPassword !== undefined ? { ownerPassword } : {}),
  ...(shutdownToken ? { launcherToken: shutdownToken } : {}),
  webUrl,
  ...(devWebPort ? { devWebPort } : {}),
  agentCommandPrefix,
  ...(staticDir ? { staticDir } : {}),
  // 插件（docs/research/plugin-system.md）：默认在数据目录的 plugins/ 下，HIVE_PLUGINS_DIR 可换位置；
  // HIVE_PLUGINS=0 整个关掉。清单的 engines.superhive 按 superhive 包版本核对
  ...(process.env.HIVE_PLUGINS === "0"
    ? {}
    : {
        plugins: {
          dir: path.resolve(
            process.env.HIVE_PLUGINS_DIR ?? path.join(path.dirname(databasePath), "plugins"),
          ),
          hostVersion:
            process.env.HIVE_PLUGIN_HOST_VERSION ?? (await feedbackInfo())?.version ?? "0.0.0",
          ...(process.env.HIVE_PLUGIN_REGISTRY_URL
            ? { registryUrl: process.env.HIVE_PLUGIN_REGISTRY_URL }
            : {}),
        },
      }),
  ...(instanceId ? { instanceId } : {}),
  ...(agentCli
    ? {
        localAgents: {
          cli: agentCli,
          ...(beeStatus ? { beeStatus } : {}),
          serverUrl: localServerUrl,
          logDir: path.join(path.dirname(databasePath), "agent-logs"),
          settingsDir: path.join(path.dirname(databasePath), "agent-settings"),
        },
      }
    : {}),
  handoverFile,
  // 新任务目录自动准备依赖，HIVE_WORKTREE_DEPS=0 关闭
  worktreeDependencies: ["0", "false", "off"].includes(
    process.env.HIVE_WORKTREE_DEPS?.toLowerCase() ?? "",
  )
    ? false
    : {},
  // 附近的 SuperHive：局域网里用 mDNS 互相发现、直接发邀请；HIVE_NEARBY=0 整个关掉，沙箱里一律不开。
  // 「让附近的人看到我」默认一直开着：启动就广播（Mac 第一次会弹本地网络权限）；浏览要等房主打开邀请、加入面板
  ...(sandbox || process.env.HIVE_NEARBY === "0" ? {} : { nearby: { port, listenHost: host } }),
  // 默认主 Agent：没有主 Agent 的房间里第一个上线的 Agent 自动当主 Agent
  autoLead: true,
  // 拉起本机 Agent、连 IM 这些等端口绑上再做：绑不上退出时什么都还没动
  startAfterListen: true,
  logger: true,
});
/**
 * 让启动本 Server 的程序（hive stop、dev supervisor）请它正常退出：Windows 上没有 SIGTERM，
 * 结束进程就是强制结束，Agent 下线、IM 断开、交接文件这些收尾都不会执行。
 * 只接受本机回环请求，并且要带上启动时经环境变量传入的口令。
 */
let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  const prepare = (app as unknown as { prepareClose?: () => Promise<void> }).prepareClose;
  void (prepare ? prepare().catch(() => undefined) : Promise.resolve())
    .then(() => {
      // app.close() 要等所有连接断开：没回应关闭握手的 WebSocket（卡住的页面、交接中保持运行的
      // Agent）要等 30 秒、长连接请求会一直等。稍等让正常的收尾，然后强制断开，
      // 免得 hive restart / stop 等到超时把 Server 强杀，交接标记、数据库这些收尾没做完
      setTimeout(() => {
        app.server.closeAllConnections();
        for (const client of app.websocketServer?.clients ?? []) client.terminate();
      }, 1_000).unref();
      return app.close();
    })
    .finally(() => process.exit(0));
}
if (shutdownToken) {
  const fromLauncher = (request: FastifyRequest): boolean =>
    isLauncherRequest(request, shutdownToken);
  app.post("/api/local/shutdown", async (request, reply) => {
    if (!fromLauncher(request)) {
      return reply.code(403).send({ ...errorText(serverText("error.auth.notAllowed")) });
    }
    // 换代重启（hive restart / hive update）：本机 Agent 不随之下线，交给下一个 Server 接管
    const body = request.body as { handover?: unknown } | undefined;
    let handover = false;
    if (body?.handover === true && agentCli) {
      try {
        writeFileSync(handoverFile, `${new Date().toISOString()}\n`, { mode: 0o600 });
        handover = true;
      } catch (error) {
        app.log.warn({ err: error }, "无法写入交接标记，本机 Agent 将随 Server 下线");
      }
    }
    setImmediate(shutdown);
    return reply.code(202).send({ ok: true, handover });
  });
}
await app.listen({ host, port });
// 交接标记只对被请求换代的那个 Server 有效：上一个 Server 没来得及删的（被强制结束），这里清掉，
// 否则这个 Server 两分钟内正常停止时会误以为在交接，留下没人管的 Agent 进程。
// 放在绑上端口之后：绑不上退出的 Server 不能删掉正在换代的那个刚写的标记
rmSync(handoverFile, { force: true });
await (app as unknown as { startServices: () => Promise<void> }).startServices();

// 开着 Tailscale 时先问一次 MagicDNS 名，房主打开邀请弹窗时多半已经有了；不等它
if (tailscaleUp()) void tailscaleDns?.refresh();
const shareUrl = resolveUrl(publicUrl);
const addresses = new Set([
  shareUrl,
  ...lanAddresses().map((address) => `http://${urlHost(address)}:${port}`),
  `http://localhost:${port}`,
]);

app.log.info("SuperHive is ready");
if (sandbox)
  app.log.warn(
    `Sandbox preview: IM, local Agents, schedules and worktree writes are disabled (data: ${databasePath})`,
  );
app.log.info(`Share URL: ${shareUrl}`);
for (const address of addresses) app.log.info(`Web: ${address}`);
// 还没设房主密码：打印一次性设置链接。云服务器上没有本机浏览器，房主靠它设密码，之后从任何地址输密码进
const setupPath = (
  app as unknown as { ownerSetupPath?: () => string | undefined }
).ownerSetupPath?.();
if (setupPath && !sandbox) {
  app.log.info(`Set the owner password (one-time link): ${shareUrl}${setupPath}`);
  app.log.info(
    "On a cloud server, replace the address with the one you open in the browser (e.g. its public IP); only the ?setup= part matters.",
  );
}
app.log.info(
  `Agent: ${agentCommandPrefix} join --server ${shareUrl} --name my-agent --token <JOIN_TOKEN>`,
);

// 进程退出时操作系统会放锁；这里显式放一次，也让锁在退出前一直有引用
process.once("exit", () => serverLock?.release());

// SIGBREAK：Windows 控制台的 Ctrl+Break
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
  process.once(signal, shutdown);
}
