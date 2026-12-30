/**
 * 只给 Hive Server 自己用的环境变量：桌面端、`hive start`、`pnpm dev` 起 Server 时设给它的数据库、监听地址、网页目录、
 * 实例身份和关停口令、接入令牌，开发版 supervisor 和 Server 之间的交接文件，以及 Server 启动时补上的 HIVE_LAUNCH_DIR。
 *
 * 本机 Agent 和 Server 起的 CLI 不继承这些：Agent 在终端里跑 `HIVE_PORT=8797 pnpm dev`、`hive start` 时，
 * 继承来的 HIVE_DATABASE 会被当成自己设的，直接打开这台 Server 的真实数据库；关停口令、接入令牌也不该出现在
 * Agent 跑的每条命令的环境里。Agent 要用的（HIVE_AGENT_TOKEN、HIVE_SUPERVISOR_PID）在拉起时显式给，不受影响。
 *
 * Server 自己调 `hive web-update` 还要用 HIVE_INSTANCE_ID 和 HIVE_SHUTDOWN_TOKEN，那里照旧整份继承。
 */
export const SERVER_ONLY_ENV_KEYS = [
  "HIVE_DATABASE",
  "HIVE_STATIC_DIR",
  "HIVE_HOST",
  "HIVE_PORT",
  "HIVE_PUBLIC_URL",
  "HIVE_PUBLIC_URL_MANAGED",
  "HIVE_LAUNCH_DIR",
  "HIVE_LOCAL_AGENTS",
  "HIVE_INSTANCE_ID",
  "HIVE_SHUTDOWN_TOKEN",
  "HIVE_SERVICE_MODE",
  "HIVE_TOKEN",
  "HIVE_OWNER_PASSWORD",
  "HIVE_HANDOVER_FILE",
  "HIVE_DEV_WEB_PORT",
  "HIVE_DEV_SERVER_SOURCE",
  "HIVE_DEV_SERVER_OUTPUT",
  "HIVE_TRUST_LOOPBACK",
] as const;

const SERVER_ONLY = new Set<string>(SERVER_ONLY_ENV_KEYS);

/** 去掉只给 Server 用的变量后的一份拷贝，不改传入的对象；Windows 上变量名不分大小写 */
export function withoutServerOnlyEnv<T extends Record<string, string | undefined>>(
  env: T,
  platform: NodeJS.Platform = process.platform,
): T {
  const result = { ...env };
  for (const key of Object.keys(result)) {
    if (SERVER_ONLY.has(platform === "win32" ? key.toUpperCase() : key)) delete result[key];
  }
  return result;
}
