import { createRequire } from "node:module";
import os from "node:os";
import { parseArgs } from "node:util";
import { ACP_PROTOCOL_VERSION } from "./acp-responder.js";
import { readAgyUsage } from "./agy-client.js";
import { noSelfUpdateEnv } from "./cli-self-update.js";
import { resolveCodexConfig, type CodexConfigOptions } from "./codex-models.js";
import type { CommandRunner } from "./command-runner.js";
import { geminiHomeEnv, hasGeminiApiKey } from "./gemini-client.js";
import { googleProfile } from "./google-profile.js";
import type { QuotaWindow } from "./hive-protocol.js";
import { agyQuota, codexQuota, grokQuota } from "./quota.js";
import { spawnStdioTransport, type StdioTransportFactory } from "./stdio-transport.js";

const usage = `
用法：
  hive quota --provider agy|codex|grok [--command PATH] [--cwd DIR] [--google-profile STAMP] [--json]

离线直接查询本机支持直查的供应商剩余额度，不创建会话、不发送模型请求。
`;

export const OFFLINE_QUOTA_PROVIDERS = ["agy", "codex", "grok"] as const;
export type OfflineQuotaProvider = (typeof OFFLINE_QUOTA_PROVIDERS)[number];

const DEFAULT_TIMEOUT_MS = 20_000;

function packageVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    return (req("../package.json") as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export type OfflineQuotaOptions = {
  provider: OfflineQuotaProvider;
  command?: string;
  cwd?: string;
  googleProfile?: string;
};

export type OfflineQuotaDependencies = {
  usageRunner?: CommandRunner;
  createTransport?: StdioTransportFactory;
  codexConfig?: (options?: CodexConfigOptions) => { providerId: string };
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  timeoutMs?: number;
};

function attachAt(readings: Array<Omit<QuotaWindow, "at">>, now: () => number): QuotaWindow[] {
  if (!readings.length) return [];
  const at = new Date(now()).toISOString();
  return readings.map((reading) => ({ ...reading, at }));
}

function queryCodexQuota(
  command: string,
  cwd: string,
  deps: OfflineQuotaDependencies,
): Promise<unknown> {
  const createTransport = deps.createTransport ?? spawnStdioTransport;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    const transport = createTransport(command, ["app-server"], {
      cwd,
      env: { ...noSelfUpdateEnv("codex"), NO_BROWSER: "1" },
      silentStderr: true,
      forwardStderr: false,
    });
    let done = false;
    const finish = (value?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      transport.kill();
      resolve(value);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    timer.unref?.();
    transport.onExit(() => finish());
    transport.onLine((line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message?.method !== undefined) {
        if (message.id !== undefined) {
          transport.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "unsupported" },
            }),
          );
        }
        return;
      }
      if (message?.id === 1) {
        if (message.error) {
          finish();
          return;
        }
        transport.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
        transport.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "account/rateLimits/read",
            params: { excludeResetCreditDetails: true },
          }),
        );
        return;
      }
      if (message?.id === 2) {
        finish(message.error ? undefined : message.result);
      }
    });
    transport.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "superhive", title: "SuperHive", version: packageVersion() },
          capabilities: null,
        },
      }),
    );
  });
}

function queryGrokQuota(
  command: string,
  cwd: string,
  deps: OfflineQuotaDependencies,
): Promise<unknown> {
  const createTransport = deps.createTransport ?? spawnStdioTransport;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    const transport = createTransport(command, ["agent", "--no-leader", "stdio"], {
      cwd,
      env: { ...noSelfUpdateEnv("grok"), NO_BROWSER: "1" },
      silentStderr: true,
      forwardStderr: false,
    });
    let done = false;
    const finish = (value?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      transport.kill();
      resolve(value);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    timer.unref?.();
    transport.onExit(() => finish());
    transport.onLine((line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message?.method !== undefined) {
        if (message.id !== undefined) {
          transport.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "unsupported" },
            }),
          );
        }
        return;
      }
      if (message?.id === 1) {
        const result = message.result as { protocolVersion?: unknown } | undefined;
        if (message.error || result?.protocolVersion !== ACP_PROTOCOL_VERSION) {
          finish();
          return;
        }
        transport.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "_x.ai/billing",
            params: {},
          }),
        );
        return;
      }
      if (message?.id === 2) {
        finish(message.error ? undefined : message.result);
      }
    });
    transport.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "superhive", title: "SuperHive", version: packageVersion() },
        },
      }),
    );
  });
}

/**
 * 本机 Server 脱机直查单个供应商配置的剩余额度。
 * - agy：按 googleProfile / 环境核实非 API key，调用 `agy usage --json`（要求 CLI >= 1.5.22）；
 * - codex：仅在生效配置为官方 openai 时短命握手 `codex app-server` 读 `account/rateLimits/read`；
 * - grok：短命握手 `grok agent --no-leader stdio` 读 `_x.ai/billing`（只认订阅制百分比，不开会话）。
 * 不修改 HOME，不打开浏览器，不向外传原始 CLI 输出或凭据。
 */
export async function readOfflineQuota(
  options: OfflineQuotaOptions,
  dependencies: OfflineQuotaDependencies = {},
): Promise<QuotaWindow[]> {
  const now = dependencies.now ?? Date.now;
  const cwd = options.cwd?.trim() || os.homedir();
  const command = options.command?.trim() || options.provider;
  const inherited = dependencies.env ?? process.env;

  if (options.provider === "agy") {
    let profile: ReturnType<typeof googleProfile>;
    try {
      profile = googleProfile("agy", options.googleProfile, cwd, inherited);
    } catch {
      return [];
    }
    const env = { ...(profile.env ?? geminiHomeEnv(inherited)), ...noSelfUpdateEnv("agy") };
    const hasApiKey = profile.auth
      ? profile.auth.method === "gemini-api-key"
      : hasGeminiApiKey(env, inherited);
    if (hasApiKey) return [];
    const raw = await readAgyUsage(command, env, dependencies.usageRunner);
    return attachAt(agyQuota(raw), now);
  }

  if (options.provider === "codex") {
    const config = (dependencies.codexConfig ?? resolveCodexConfig)({ cwd, env: inherited });
    if (config.providerId !== "openai") return [];
    const reply = (await queryCodexQuota(command, cwd, dependencies)) as
      { rateLimitsByLimitId?: { codex?: unknown }; rateLimits?: unknown } | undefined;
    return attachAt(codexQuota(reply?.rateLimitsByLimitId?.codex ?? reply?.rateLimits), now);
  }

  const reply = await queryGrokQuota(command, cwd, dependencies);
  return attachAt(grokQuota(reply), now);
}

export async function quotaCommand(argv: string[]): Promise<void> {
  const parsed = parseArgs({
    args: argv,
    options: {
      provider: { type: "string" },
      command: { type: "string" },
      cwd: { type: "string" },
      "google-profile": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    console.log(usage);
    return;
  }
  const provider = parsed.values.provider as OfflineQuotaProvider | undefined;
  if (!provider || !OFFLINE_QUOTA_PROVIDERS.includes(provider)) {
    throw new Error(
      `不支持的离线额度查询 provider “${provider ?? ""}”；可用：${OFFLINE_QUOTA_PROVIDERS.join("、")}。`,
    );
  }
  const quota = await readOfflineQuota({
    provider,
    ...(parsed.values.command ? { command: parsed.values.command } : {}),
    ...(parsed.values.cwd ? { cwd: parsed.values.cwd } : {}),
    ...(parsed.values["google-profile"] !== undefined
      ? { googleProfile: parsed.values["google-profile"] }
      : {}),
  });
  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify({ quota })}\n`);
    return;
  }
  if (!quota.length) {
    console.log("未返回额度");
    return;
  }
  for (const w of quota) {
    const scope = [w.pool, w.kind].filter(Boolean).join("/");
    const val = w.remaining !== undefined ? `${Math.round(w.remaining)}%` : (w.status ?? "unknown");
    console.log(`${scope}: ${val}`);
  }
}
