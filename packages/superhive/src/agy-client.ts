import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AcpResponder, type AcpResponderDependencies, type AcpToolCall } from "./acp-responder.js";
import { defaultCommandRunner, type CommandRunner } from "./command-runner.js";
import { classifyText, isUpstreamKind } from "./failure.js";
import { agyQuota } from "./quota.js";
import { compareVersions } from "./update.js";
import { googleProfile } from "./google-profile.js";
import { geminiHomeEnv, hasGeminiApiKey } from "./gemini-client.js";
import type { HiveMcpConnection } from "./hive-mcp-config.js";
import { AgentSessionInvalidError, AgentUpstreamError, type AgentAccessMode } from "./responder.js";
import { noSelfUpdateEnv } from "./cli-self-update.js";
import { agyDiagnostics } from "./agy-diagnostics.js";

/**
 * agy（Antigravity CLI）的权限：默认模式下读文件、写文件、跑命令、调 MCP 工具都发 session/request_permission，
 * 由 AcpResponder 按档位裁决（只读只放行读取类；工作区放行命令和 cwd 内的改动）；
 * full 用 --dangerously-skip-permissions 全部自动放行。
 */
export function agyAccessArgs(access: AgentAccessMode): string[] {
  return access === "full" ? ["--dangerously-skip-permissions"] : [];
}

/** agy 的 MCP 工具名是 mcp_<server>_<tool>；Hive 的工具都以 hive_ 开头 */
export function isAgyHiveTool(toolCall: AcpToolCall): boolean {
  return typeof toolCall.name === "string" && toolCall.name.startsWith("mcp_hive_hive_");
}

/**
 * agy 在 initialize 里声明 _meta.antigravity.systemPrompt.append：打开会话（new / resume / load）时带上，
 * 内容追加进 agy 自己的系统提示，随会话保存；resume 时带新的会替换旧的（1.5.14 实测）
 */
export function agySystemPromptMeta(instructions: string): Record<string, unknown> {
  return { antigravity: { systemPrompt: { append: instructions } } };
}

/**
 * 让 agy 把 Hive 的工具直接交给模型，打开会话（new / resume / load）时每次都带。
 *
 * agy 1.5.26 起，客户端随会话接入的 MCP（Hive 就是这种）默认改成懒加载：模型不直接拿到工具，先调 agy 内置的
 * call_mcp_tool，由 agy 转调。call_mcp_tool 的参数由模型现写：模型把参数写成一段 JSON 文本时（agy 不做转换，
 * 原样转交），MCP 拒收（expected record, received string），Hive 的工具就一个都调不成；只读档下这类调用的权限
 * 请求还认不出是 Hive 的工具，会先被档位拒掉。agy 给需要完整工具定义的客户端留了这个开关，带上就回到 1.5.25
 * 及之前的做法：工具定义直接给模型，不经过 call_mcp_tool。
 * 只开 hive 这一个：用户自己在 agy 里配的 MCP 不受影响。名单里的名字要和 acpHiveMcpServer 注入的服务名一致
 */
export function agyEagerHiveMcpMeta(): Record<string, unknown> {
  return { antigravity: { eagerMcpServers: ["hive"] } };
}

/** agy 1.5+ 重试空回复时会把这段提示写进 agent_message_chunk；只剥离段首，不碰正文中间的引用 */
const AGY_RETRY_NOTICE =
  /^(?:\s*⚠\s*Model produced invalid output\.(?:\s*Retrying(?:\.\.\.|…))?\s*)+/i;

/**
 * agy 会把部分执行器、会话重建和鉴权失败直接写进 agent_message_chunk 并返回 end_turn；
 * 只匹配段首，避免正常回答里引用报错示例时误拦
 */
const AGY_REPLY_ERROR =
  /^(?:⚠\s*agent executor error:|⚠\s*UNAUTHENTICATED\b|(?:⚠\s*)?Failed to rebuild agent:|(?:⚠\s*)?API key not valid\.|(?:⚠\s*)?Agent execution error:)/i;

/** 段首明确是认证拒绝：优先于正文里可能出现的 Session not found 等会话失效字样 */
const AGY_AUTH_PREFIX = /^(?:⚠\s*UNAUTHENTICATED\b|(?:⚠\s*)?API key not valid\.)/i;

/** 正文里明示的 401/403 状态码：认证拒绝优先于旧会话失效文案，避免丢弃会话重试或绕过固定认证提示 */
const AGY_EXPLICIT_AUTH_STATUS =
  /(?:\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:[ _]?code)?|API error)[ :=]+|Request rejected \(|\(code\s+)(401|403)\b/i;

const AGY_CONTEXT_OVERFLOW =
  /maxMessageTokens must be positive|no messages fit within the context token budget/;

export function sanitizeAgyReply(text: string): string {
  return text.replace(AGY_RETRY_NOTICE, "");
}

export function classifyAgyReplyError(
  text: string,
  sessionId: string,
  options: { executed?: boolean; authHint?: string } = {},
): Error | undefined {
  if (!AGY_REPLY_ERROR.test(text)) return undefined;
  const executed = Boolean(options.executed);
  if (AGY_AUTH_PREFIX.test(text)) {
    return new AgentUpstreamError(options.authHint ?? text, sessionId, "auth", executed);
  }
  const kind = classifyText(text);
  if (kind === "session_invalid") {
    if (AGY_EXPLICIT_AUTH_STATUS.test(text)) {
      return new AgentUpstreamError(options.authHint ?? text, sessionId, "auth", executed);
    }
    return new AgentSessionInvalidError(text, executed);
  }
  if (options.authHint && (kind === "auth" || AGY_EXPLICIT_AUTH_STATUS.test(text))) {
    return new AgentUpstreamError(options.authHint, sessionId, "auth", executed);
  }
  if (AGY_CONTEXT_OVERFLOW.test(text))
    return new AgentUpstreamError(text, sessionId, "context_overflow", executed);
  return new AgentUpstreamError(text, sessionId, isUpstreamKind(kind) ? kind : undefined, executed);
}

export const AGY_AUTH_HINT =
  "请先在这台电脑的终端运行一次 agy，用 Google 账号登录；也可以在 ~/.gemini/.env 里配置 GEMINI_API_KEY（自建接口再加 GOOGLE_GEMINI_BASE_URL）改用 API key。然后再 @ 它";

function supportsUsage(version?: string) {
  const match = version
    ?.trim()
    .match(
      /^(?:(?:agy|antigravity)(?: cli)? )?(?:version:? )?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?=\s|$|\+)/im,
    );
  return !!match && compareVersions(match[1]!, "1.5.22") >= 0;
}

/** 只用 1.5.22 起的非交互子命令，不走 -p、登录流程或模型调用。诊断和原始输出不外传。 */
export async function readAgyUsage(
  command: string,
  env: Record<string, string>,
  runner: CommandRunner = defaultCommandRunner,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "hive-agy-usage-"));
  const run = (args: string[], timeout: number) =>
    runner(command, args, {
      cwd,
      signal: AbortSignal.timeout(timeout),
      env: { ...env, CI: "1", NO_BROWSER: "1" },
    });
  try {
    // Agent 挂着时 CLI 也可能换版。旧版本不认识 usage，不能把它当成一条提示送进去。
    const version = await run(["--version"], 3000);
    if (!supportsUsage(version.stdout || version.stderr)) return;
    const { stdout } = await run(["usage", "--json"], 19_500);
    return JSON.parse(stdout) as unknown;
  } catch {
    return;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function createAgyResponder(
  options: {
    command: string;
    startupVersion?: string;
    googleProfile?: string;
    cwd: string;
    hive: HiveMcpConnection;
    access?: AgentAccessMode;
    /** agy 的模型，如 gemini-3.1-pro（见 hive models --provider agy） */
    model?: string;
    log?: (message: string) => void;
  },
  dependencies?: AcpResponderDependencies & { usageRunner?: CommandRunner },
): AcpResponder {
  const access = options.access ?? "read-only";
  // 关掉自更新是兜底：agy acp 本身不更新（见 cli-self-update.ts）
  const profile = googleProfile("agy", options.googleProfile, options.cwd);
  const env = { ...(profile.env ?? geminiHomeEnv()), ...noSelfUpdateEnv("agy") };
  const hasApiKey = profile.auth ? profile.auth.method === "gemini-api-key" : hasGeminiApiKey(env);
  return new AcpResponder(
    {
      label: "agy",
      ...(!hasApiKey && supportsUsage(options.startupVersion)
        ? {
            readQuota: async () =>
              agyQuota(await readAgyUsage(options.command, env, dependencies?.usageRunner)),
          }
        : {}),
      command: options.command,
      // agy acp 没有指定模型的参数：启动时的模型按会话用 session/set_config_option 切
      args: ["acp", ...agyAccessArgs(access)],
      ...(Object.keys(env).length ? { env } : {}),
      cwd: options.cwd,
      hive: {
        ...options.hive,
        ...(profile.compact ? { compactTools: true } : {}),
        toolSchema: "gemini",
      },
      access,
      isHiveTool: isAgyHiveTool,
      sanitizeReply: sanitizeAgyReply,
      // agy 会把部分执行失败、会话重建失败和鉴权失败写进 agent_message_chunk，随后仍返回 end_turn。
      replyError(text, sessionId, executed) {
        return classifyAgyReplyError(text, sessionId, {
          ...(executed ? { executed } : {}),
          ...(profile.auth ? { authHint: profile.auth.hint } : {}),
        });
      },
      // 没登录 Google 账号时，环境里有 GEMINI_API_KEY 就用它登录（会连 GOOGLE_GEMINI_BASE_URL 指的接口）
      ...(profile.auth
        ? { fixedAuth: profile.auth }
        : {
            auth: {
              hint: AGY_AUTH_HINT,
              apiKeyMethod: "gemini-api-key",
              hasApiKey,
            },
          }),
      ...(options.model ? { defaultModel: options.model } : {}),
      systemPromptMeta: agySystemPromptMeta,
      sessionMeta: agyEagerHiveMcpMeta(),
      promptSteer: true,
      diagnostics: agyDiagnostics(AGY_AUTH_HINT, options.log),
    },
    dependencies,
  );
}
