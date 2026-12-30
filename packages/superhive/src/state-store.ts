import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PromptContextSnapshot } from "./prompt-context.js";

export type ExecutionStep = { summary: string; done: boolean; irreversible?: boolean };

/** 同一批消息等待自动接续时保留的工具记录。只有执行过工具的任务才有这条记录。 */
export type ToolHistory = {
  executionId: string;
  /** 工具所属的会话。自动接续时不得把原任务重发到其他会话。 */
  threadId?: string;
  mutated?: boolean;
  /** 最多 20 条脱敏的操作摘要。 */
  steps?: ExecutionStep[];
};

/** 单个会话槽的执行意图（主对话落顶层 inflight，子会话按 sessionScope 落 inflights） */
export type InflightState = ToolHistory & {
  messageIds: string[];
  /** 同批的每条消息可以处于不同的服务端重试轮次。旧记录只按首轮恢复。 */
  attempts?: Record<string, number>;
  startedAt: string;
  /** 这些提及里最小的 seq：重启后补拉原文从它之前开始，不受 lastProcessedSeq 已越过它影响 */
  minSeq?: number;
  /** 启动请求即将发出，尚未确认回合并处理完提前到达的工具通知。 */
  pendingTurnStart?: true;
  /** 含只读工具。续接时如果会话失效，不能把同一任务当成尚未执行。 */
  toolUsed?: true;
  /** 模型已经返回，正在交付。即使没有工具调用，进程重启也不能重新请求模型。 */
  delivering?: true;
  /** 本次交付对应的用量，和同一任务已结束的准备回合分开。 */
  deliveryUsageId?: string;
  /** 本轮期间活着的运行时子进程；重启时还有没退出的，说明旧回合可能仍在执行 */
  runtimePids?: number[];
  /** 这一轮开始时的工作目录：中断后若会话接不上（比如已切到新任务目录），新会话要知道去哪核对 */
  cwd?: string;
  /** 这一轮所在的道：中断后接着做时回到原来那一道 */
  laneKey?: string;
  /** 所属房间会话（"main" 或子会话 UUID） */
  sessionScope?: string;
};

/** 单个房间会话槽绑定的会话上下文（主对话直接存于 AgentState 顶层，子会话存于 AgentState.sessions[sessionId]） */
export type SessionSlotState = {
  threadId?: string;
  lane?: string;
  workspace?: string;
  topicSeq?: number;
  promptContext?: {
    threadId: string;
    whiteboard?: PromptContextSnapshot;
    members?: PromptContextSnapshot;
  };
  instructionsDigest?: string;
  briefTurns?: number;
  lastFullPromptAt?: string;
  compactedSinceFull?: boolean;
  lastTurnEndedAt?: string;
  lastRequestAt?: string;
  lastCacheTtlMs?: number;
  sessionCost?: { threadId: string; usd: number };
  sessionStats?: SessionStats;
};

export type AgentState = {
  /** 本机 Claude 的接入来源版本，绝不含凭据。 */
  claudeProfile?: string;
  /** 运行时、来源版本和工具档位，不含网关地址和密钥。 */
  googleProfile?: string;
  serverUrl: string;
  roomId: string;
  username: string;
  threadId?: string;
  /**
   * 当前会话属于哪一道（见 docs/research/task-scoped-sessions.md）：没有就是房间主对话 main，
   * 子会话以 session/编号/ 开头，委派再按调用 ID 分道。别的道的会话收在 parkedSessions 里。
   */
  lane?: string;
  lastProcessedSeq: number;
  /** 房间全局游标用来补派，提示词另按主对话、各子会话分别增量读取。 */
  roomSessionSeqs?: Record<string, number>;
  processedMessageIds: string[];
  /** 已处理消息的原派发轮次，只存第二轮及以后。终态确认后仍可能收到停止请求。 */
  processedAttempts?: Record<string, number>;
  /**
   * 调用 Provider 之前先落盘的执行意图（参考 yobiru 的 write-ahead intent）。
   * 进程在执行途中退出时据此得知"结果未知"，不会在重启后盲目重跑可能有副作用的任务。
   * 主对话保存在此字段（兼容旧版）；并行执行的子会话按子会话 ID 保存在 inflights 中。
   */
  inflight?: InflightState;
  /** 按子会话 UUID 分槽落盘的执行意图（并行执行时每个活跃子会话各一条） */
  inflights?: Record<string, InflightState>;
  /** 按子会话 UUID 各自保存的活跃会话状态（主对话直接保留在顶层字段中以兼容旧版） */
  sessions?: Record<string, SessionSlotState>;
  /** 消息在两次执行之间排队时也要保留保护，下一轮接手或任务结束就删除。 */
  pendingTools?: Record<string, ToolHistory>;
  /** 等待本地重试的原派发轮次。即使没用过工具，也可能被后来完成的消息越过。 */
  waitingAttempts?: Record<string, number>;
  /** 中断后转给人决定的提及：当时记下的改动步骤，人点「继续」时交给 Agent（最多留 50 条） */
  interruptedSteps?: Record<string, ExecutionStep[]>;
  /**
   * 退出前没能送达服务端的终态回报（按触发消息）：Server 先断开、Agent 随后被结束时，停止回报只进了
   * 内存 outbox。下次加入时服务端那条调用还没落定就补发，否则它会一直挂着，10 分钟后被判「结果未知」
   */
  undeliveredReports?: Record<string, Omit<import("./hive-protocol.js").InvocationReport, "type">>;
  /** 模型已返回、服务端还未确认入账的回合。只存用量和归属，不存输出。 */
  pendingUsage?: Record<
    string,
    { messageId: string; usage: import("./hive-protocol.js").AgentUsage }
  >;
  /** 进程中途退出后已自动重跑的次数（按触发消息），用于封顶并写进状态说明；处理完即删 */
  crashResumes?: Record<string, number>;
  /** 距上次发送完整上下文（成员、白板、规则提示）以来的轮数与时间，用于提示节流 */
  briefTurns?: number;
  lastFullPromptAt?: string;
  /** 上次发完整上下文之后 Runtime 压缩过会话：下一轮重发全量 */
  compactedSinceFull?: boolean;
  /** Legacy fingerprint, ignored after migrating to rendered semantic snapshots. */
  whiteboardDigest?: string;
  /** Last successfully sent context, bound to the provider thread (not the Bridge process). */
  promptContext?: {
    threadId: string;
    whiteboard?: PromptContextSnapshot;
    members?: PromptContextSnapshot;
  };
  /** 会话里最近一次注入的规则指纹；规则变了（升级、改角色）就立即重新注入 */
  instructionsDigest?: string;
  /** 当前 Provider 会话所属话题的起点（话题分隔消息的 seq）；遇到更新的分隔就换新会话 */
  topicSeq?: number;
  /** 当前 Provider 会话所在的工作目录；房间换了工作区就换新会话 */
  workspace?: string;
  /** 上一轮模型调用结束的时间；用量统计据此判断提示缓存是否可能已经过期 */
  lastTurnEndedAt?: string;
  /** 上一轮最后一次模型请求的时间，用来算本轮第一次请求前空闲了多久 */
  lastRequestAt?: string;
  /** 上一轮写入缓存的有效期（观测到 1 小时写入为 3600000）；Runtime 不区分时为空 */
  lastCacheTtlMs?: number;
  /** Runtime 自报的会话累计费用，按会话记录，用来算出每一轮的费用 */
  sessionCost?: { threadId: string; usd: number };
  /** 当前会话有多长：决定主道要不要换新（见 lane-renewal.ts） */
  sessionStats?: SessionStats;
  /**
   * 换到别的任务目录时先收起来的会话（每个房间对话分别保留自己的目录和委派）：回到原目录时接回，
   * 不用丢掉原来那段对话。开了新话题后收起的作废。
   */
  parkedSessions?: ParkedSession[];
  /**
   * 房主给它换了新会话（记下要求的时刻）：手上的任务做完、下一轮开工前把所有会话丢掉。
   * 先落盘再应答，做完之前进程退出，下次启动时照样换
   */
  newSessionRequested?: string;
  /** 按单个房间会话（"main" 或子会话 UUID）记下的换新会话请求，互不误杀其他并发会话 */
  newSessionRequestedSessions?: Record<string, string>;
};

/** 收起来的会话：只留和这段会话绑定的状态，回到原目录时原样放回 */
export type ParkedSession = {
  /** 会话所在目录；没有固定工作目录的 Agent 为空字符串 */
  workspace: string;
  /** 所在的道；没有就是主道 main */
  lane?: string;
  threadId: string;
  /** 收起时已经处理到的消息位置：接回后告诉 Agent 这之后的消息是在别的目录里处理的 */
  seenSeq: number;
  /** 收起时所在话题；开了新话题就不再接回 */
  topicSeq?: number;
  parkedAt: string;
  promptContext?: AgentState["promptContext"];
  instructionsDigest?: string;
  briefTurns?: number;
  lastFullPromptAt?: string;
  lastTurnEndedAt?: string;
  lastRequestAt?: string;
  lastCacheTtlMs?: number;
  sessionCost?: AgentState["sessionCost"];
  /** 收起前刚压缩过、还没补发全量：接回后第一轮补发完整的成员和白板 */
  compactedSinceFull?: boolean;
  sessionStats?: SessionStats;
};

/** 一段会话的长度：运行时报了上下文大小就用它，没报就按发出和收到的字符估算（estimated） */
export type SessionStats = {
  threadId: string;
  contextTokens: number;
  estimated?: boolean;
  /** 这段会话已经跑了几轮 */
  turns: number;
};

/**
 * 只读 Agent 的默认工作目录：每个 Agent 身份固定一个空目录，而不是每次启动随机创建。
 * opencode、omp、Claude Code 等按工作目录存放会话，目录固定后重启才能恢复原会话。
 */
export function agentWorkspaceDir(
  stateDir: string,
  identity: { serverUrl: string; username: string; provider: string },
): string {
  const dir = path.join(stateDir, "workspaces", workspaceKey(identity));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 改名后新名字的目录是指向旧目录的链接：用实际路径，会话里记的工作目录不变，才不会被当成换了目录重开会话
  return lstatSync(dir).isSymbolicLink() ? realpathSync(dir) : dir;
}

/**
 * 改名后第一次启动（本机 Server 传 --renamed-from 旧名字）：把旧名字下的东西接过来，会话接着用。
 * - 各房间的状态文件（会话 ID、消息游标等）：文件名按名字算，搬到新名字的文件名下，username 改成新名字；
 *   新名字下已经有的不覆盖。
 * - 只读 Agent 的默认工作目录：Claude Code 等按目录存会话，目录变了就续不上。新名字的目录指向旧目录
 *   （软链；Windows 用 junction），进程在里面看到的实际路径还是旧的，以后每次启动都一样。
 * 出错只记日志，不挡启动：最多是从新会话开始。
 */
export function adoptRenamedState(
  stateDir: string,
  identity: { serverUrl: string; username: string; provider: string; access?: string },
  previousNames: string[],
  log: (message: string) => void = () => undefined,
): void {
  const key = identity.username.toLocaleLowerCase();
  const previous = previousNames.filter(
    (name, index) =>
      name.toLocaleLowerCase() !== key &&
      previousNames.findIndex((other) => other.toLocaleLowerCase() === name.toLocaleLowerCase()) ===
        index,
  );
  if (!previous.length) return;
  const workspaces = path.join(stateDir, "workspaces");
  const target = path.join(workspaces, workspaceKey({ ...identity }));
  if (!existsSync(target)) {
    for (const name of previous) {
      const source = path.join(workspaces, workspaceKey({ ...identity, username: name }));
      if (!existsSync(source)) continue;
      try {
        symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
      } catch (error) {
        log(`[hive] 没能沿用改名前的工作目录：${String(error)}`);
      }
      break;
    }
  }
  let files: string[];
  try {
    files = readdirSync(stateDir).filter((file) => file.endsWith(".json"));
  } catch {
    return;
  }
  for (const file of files) {
    const filename = path.join(stateDir, file);
    let data: AgentState;
    try {
      data = JSON.parse(readFileSync(filename, "utf8")) as AgentState;
    } catch {
      continue;
    }
    if (data.serverUrl !== identity.serverUrl || typeof data.roomId !== "string") continue;
    const name = previous.find(
      (item) => item.toLocaleLowerCase() === String(data.username).toLocaleLowerCase(),
    );
    if (!name) continue;
    const same = (username: string) =>
      new StateStore(stateDir, { ...identity, roomId: data.roomId, username }).filename;
    // 只接自己的：同一个 Server、同一种运行时和权限档位下旧名字的那份
    if (same(name) !== filename) continue;
    const next = same(identity.username);
    if (existsSync(next)) continue;
    try {
      const temporary = `${next}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(
        temporary,
        `${JSON.stringify({ ...data, username: identity.username }, null, 2)}\n`,
        { mode: 0o600 },
      );
      renameSync(temporary, next);
      unlinkSync(filename);
      log(`[hive] #${data.roomId}：接上改名前（${name}）的会话`);
    } catch (error) {
      log(`[hive] #${data.roomId}：没能接上改名前的会话：${String(error)}`);
    }
  }
}

function workspaceKey(identity: { serverUrl: string; username: string; provider: string }) {
  return createHash("sha256")
    .update(`${identity.serverUrl}\0${identity.username.toLocaleLowerCase()}\0${identity.provider}`)
    .digest("hex")
    .slice(0, 20);
}

export class StateStore {
  readonly filename: string;
  /** 同一个状态文件的写入串行执行，避免并发保存时互相覆盖或抢同一个临时文件 */
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly stateDir: string,
    identity: {
      serverUrl: string;
      roomId: string;
      username: string;
      provider?: string;
      access?: string;
    },
  ) {
    const providerKey =
      identity.provider && identity.provider !== "codex" ? `\0${identity.provider}` : "";
    const accessKey =
      identity.access && identity.access !== "read-only" ? `\0${identity.access}` : "";
    const key = createHash("sha256")
      .update(
        `${identity.serverUrl}\0${identity.roomId}\0${identity.username.toLocaleLowerCase()}${providerKey}${accessKey}`,
      )
      .digest("hex")
      .slice(0, 20);
    this.filename = path.join(stateDir, `${key}.json`);
  }

  async load(): Promise<AgentState | undefined> {
    try {
      const data = JSON.parse(await readFile(this.filename, "utf8")) as AgentState;
      if (
        typeof data.serverUrl !== "string" ||
        typeof data.roomId !== "string" ||
        typeof data.username !== "string" ||
        !Number.isInteger(data.lastProcessedSeq) ||
        !Array.isArray(data.processedMessageIds) ||
        (data.inflight !== undefined &&
          (typeof data.inflight.executionId !== "string" ||
            !Array.isArray(data.inflight.messageIds))) ||
        (data.inflights !== undefined &&
          (typeof data.inflights !== "object" ||
            data.inflights === null ||
            Object.values(data.inflights).some(
              (item) =>
                !item || typeof item.executionId !== "string" || !Array.isArray(item.messageIds),
            )))
      ) {
        throw new Error("State file has an invalid shape.");
      }
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`无法读取 Agent 状态文件 ${this.filename}: ${String(error)}`);
    }
  }

  save(state: AgentState): Promise<void> {
    // 在排队时就取快照：调用方之后继续修改 state 不影响这次写入的内容
    const content = `${JSON.stringify(state, null, 2)}\n`;
    const write = this.writes.then(async () => {
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      const temporary = `${this.filename}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, content, { mode: 0o600 });
      await rename(temporary, this.filename);
      await chmod(this.filename, 0o600);
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
