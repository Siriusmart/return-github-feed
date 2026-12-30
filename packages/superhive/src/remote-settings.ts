import { RUNTIME_EFFORTS, type ModelList, type ModelProvider } from "./models-command.js";
import { agyProbeFailure } from "./agy-diagnostics.js";

/**
 * 用 hive join 接进来的 Agent（不归 Server 的本机 Agent 管）在网页上改的设置：模型、思考强度。
 *
 * - 只有凭房主凭据接入时才认（见 ownerCredential）；Server 那边也只给房主身份的连接推。
 * - 设置存在 Server 上（按 Agent 名字）：每次加入房间时 Server 推一份 agent.settings，网页上改了再推一份。
 *   Bridge 只记在内存里，重连、重启后加入时 Server 会再推，所以不用存到本机。
 * - 同一个进程加入的所有房间共用一份；每一轮开始时读，所以下一轮起生效。
 *   Claude 的常驻进程按启动参数复用，模型变了自动换一个进程接着原会话；Codex、ACP 系（opencode、omp、
 *   Gemini、Grok、Antigravity）在原会话上切模型；Copilot、OpenClaw 本来就每轮起一个进程。
 * - 网页上没设（null）时用启动命令里的 --model、CLI 自己的配置。「换个模型重试」选的仍然优先，只管那一次。
 * - 网页要看这台电脑上能用的模型时，Server 发 agent.models.request，这里按 hive models 的同一套逻辑现查
 *   （缓存 10 分钟），只有被问到才查，不在每次加入时都起一遍 CLI。
 */

/** 这个 Bridge 认得的可选能力，加入房间时上报（和 @superhive/protocol 的 AGENT_FEATURES 一致） */
export const REMOTE_CONTROL_FEATURES = ["settings", "models"];

export type PushedSettings = { model: string | null; effort: string | null };

/**
 * 是不是房主凭据（总令牌、房主设备令牌）：访客邀请（hvi_）、访客会话（hvs_）不是。
 * 凭访客身份带进别人房间的 Agent 不认网页下发的设置：那边的房主不能改你的 Agent 用哪个模型
 */
export function ownerCredential(token: string): boolean {
  return !/^hv[is]_/.test(token);
}

const MODELS_CACHE_MS = 10 * 60_000;

export class RemoteAgentControl {
  private pushed: PushedSettings | undefined;
  private modelsCache: { at: number; result: Promise<ModelList> } | undefined;

  constructor(
    private readonly options: {
      provider: string;
      /** 运行时的命令（--command 改过的） */
      command?: string;
      /** 列模型时的工作目录：Claude 的项目级配置会盖过全局配置 */
      cwd?: string;
      /** 启动命令里的 --model：网页上「按启动命令」实际用的就是它，列表里标成默认 */
      launchModel?: string;
      /** hive models 的那套逻辑；测试注入 */
      listModels?: (input: {
        provider: ModelProvider;
        command?: string;
        cwd?: string;
      }) => Promise<ModelList>;
      log?: (line: string) => void;
      now?: () => number;
    },
  ) {}

  /** 现在网页上设的（还没收到时为 undefined：按启动参数跑） */
  current(): PushedSettings | undefined {
    return this.pushed;
  }

  /** 收到 agent.settings：记下来，变了才打一行日志（多个房间各推一份，只记一次） */
  apply(next: PushedSettings): boolean {
    const changed =
      this.pushed?.model !== next.model ||
      this.pushed?.effort !== next.effort ||
      this.pushed === undefined;
    const announce =
      changed && (this.pushed !== undefined || next.model !== null || next.effort !== null);
    this.pushed = { model: next.model, effort: next.effort };
    if (announce)
      this.options.log?.(
        this.options.provider === "agy"
          ? "[hive] agy 的网页设置已更新，下一轮起生效"
          : `[hive] 网页上的设置：模型 ${next.model ?? "（按启动参数）"}，思考强度 ${next.effort ?? "（按 CLI 配置）"}，下一轮起生效`,
      );
    return changed;
  }

  /** 这台电脑上这个运行时能用的模型：按 hive models 的同一套逻辑，缓存 10 分钟，失败的不缓存 */
  models(refresh = false): Promise<ModelList> {
    const now = (this.options.now ?? Date.now)();
    if (!refresh && this.modelsCache && now - this.modelsCache.at < MODELS_CACHE_MS)
      return this.modelsCache.result;
    const list =
      this.options.listModels ??
      (async (input: { provider: ModelProvider; command?: string; cwd?: string }) =>
        (await import("./models-command.js")).listModels(input));
    const provider = this.options.provider as ModelProvider;
    const result = list({
      provider,
      ...(this.options.command ? { command: this.options.command } : {}),
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
    })
      .then((value) => this.withLaunchModel(value))
      .catch((error: unknown): ModelList => ({
        provider,
        source: "preset",
        models: [],
        efforts: [...(RUNTIME_EFFORTS[provider] ?? [])],
        error:
          provider === "agy"
            ? agyProbeFailure("models", error)
            : (error instanceof Error ? error.message : String(error)).slice(0, 300),
      }));
    const entry = { at: now, result };
    this.modelsCache = entry;
    void result.then((value) => {
      if (value.error && this.modelsCache === entry) this.modelsCache = undefined;
    });
    return result;
  }

  /** 启动时指定了 --model：不设时用的就是它，不是 CLI 配置里的默认，列表照此标默认（不在列表里的补上） */
  private withLaunchModel(list: ModelList): ModelList {
    const launch = this.options.launchModel;
    if (!launch) return list;
    const listed = list.models.some((model) => model.id === launch);
    return {
      ...list,
      models: [
        ...(listed ? [] : [{ id: launch, isDefault: true }]),
        ...list.models.map((model) =>
          model.id === launch
            ? { ...model, isDefault: true }
            : model.isDefault
              ? withoutDefault(model)
              : model,
        ),
      ],
    };
  }
}

/** 列表里原来标的默认去掉：默认的是启动命令里的那个 */
function withoutDefault<T extends { isDefault?: boolean }>(model: T): T {
  const copy = { ...model };
  delete copy.isDefault;
  return copy;
}
