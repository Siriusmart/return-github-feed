import { useEffect, useRef, useState } from "react";
import {
  type LocalAgent,
  type LocalAgentModelsResponse,
  type Participant,
} from "@superhive/protocol";

type ModelSource = Pick<LocalAgent, "provider" | "resolvedProfileId" | "profileRevision"> &
  Partial<Pick<LocalAgent, "cwd">>;

/** 和 Server 的 modelsKey 一致：固定来源按配置版本，Gemini 认证和 Claude / Codex CLI 还受项目影响。 */
function modelSource({ provider, resolvedProfileId, profileRevision, cwd }: ModelSource) {
  if (resolvedProfileId && resolvedProfileId !== "cli") {
    const source = provider + ":" + (profileRevision ?? resolvedProfileId);
    return provider === "gemini" && cwd ? source + ":" + cwd : source;
  }
  return cwd && (provider === "claude" || provider === "codex") ? provider + "\0" + cwd : provider;
}

/** 只用成员对应的模型表解释别名和默认模型。 */
export type RuntimeModelLists = ReadonlyMap<string, LocalAgentModelsResponse>;

/**
 * 同一来源只选一个 Agent 拉模型列表。按 ID 选，避免名单顺序变化时反复请求。
 * 来源或代表 Agent 变化时淘汰旧响应，其他成员不用跟着重新加载。
 */
export function useRuntimeModels(
  agents: ReadonlyArray<ModelSource & Pick<LocalAgent, "id">>,
  load: ((id: string) => Promise<LocalAgentModelsResponse>) | undefined,
): RuntimeModelLists {
  const [cache, setCache] = useState<Map<string, { id: string; list: LocalAgentModelsResponse }>>(
    () => new Map(),
  );
  const bySource = new Map<string, string>();
  for (const agent of agents) {
    const source = modelSource(agent);
    const first = bySource.get(source);
    if (!first || agent.id < first) bySource.set(source, agent.id);
  }
  const lists = new Map<string, LocalAgentModelsResponse>();
  for (const [source, id] of bySource) {
    const cached = cache.get(source);
    if (cached?.id === id) lists.set(source, cached.list);
  }
  const key = JSON.stringify([...bySource].sort());
  // 接口函数每次渲染可能是新的，只在请求目标变了时重拉。
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const load = loadRef.current;
    if (lists.size !== cache.size) {
      setCache(new Map([...cache].filter(([source]) => lists.has(source))));
    }
    if (!load) return;
    let cancelled = false;
    for (const [source, id] of bySource) {
      if (lists.has(source)) continue;
      load(id).then(
        (list) => {
          if (cancelled || !list.models.length) return;
          setCache((current) => new Map(current).set(source, { id, list }));
        },
        () => undefined,
      );
    }
    return () => {
      cancelled = true;
    };
  }, [key]);
  return lists;
}

/** Claude 的完整模型 id 没有现成名称：claude-opus-5-5[1m] → Opus 5.5 (1M) */
function claudeName(id: string): string | undefined {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(id);
  if (!match) return undefined;
  const family = match[1]!.charAt(0).toUpperCase() + match[1]!.slice(1).toLowerCase();
  const version = match[3] ? `${match[2]}.${match[3]}` : match[2];
  return `${family} ${version}${match[4] ? " (1M)" : ""}`;
}

/**
 * 模型的显示名：CLI 给了名称用名称，Claude 的完整 id 换成「Opus 5.5」，再不行用 models.dev 资料库里对上的名称，
 * 都没有就是 id 本身
 */
export function modelDisplayName(id: string, list?: LocalAgentModelsResponse): string {
  const entry = list?.models.find((model) => model.id === id);
  return entry?.label?.trim() || claudeName(id) || entry?.catalog?.name.trim() || id;
}

/** 成员行只省去重复的厂商前缀。保留版本、变体和网关起的名字，详情仍用完整名称。 */
export function shortMemberModel({ id, name }: { id: string; name: string }): string {
  if (name !== id) return name.replace(/^Claude (?=Opus\b|Sonnet\b|Haiku\b)/i, "");
  const model = id.split("/").at(-1) || id;
  return claudeName(model) ?? model.replace(/^gpt-(?=\d)/i, "GPT-");
}

/**
 * 成员在用的模型：这个房间上一轮实际用的（运行时报的，Hive 重启后也在）；没回复过就用本机 Agent 设置里选的；
 * 设置是「运行时默认」就用运行时列出的默认模型；都不知道返回 undefined
 */
export function memberModel(
  participant: Pick<Participant, "username" | "provider" | "lastModel">,
  localAgents: ReadonlyArray<
    ModelSource & Pick<LocalAgent, "name" | "model" | "profilePendingRestart">
  >,
  lists: RuntimeModelLists,
): { id: string; name: string } | undefined {
  const name = participant.username.toLocaleLowerCase();
  const local = localAgents.find(
    (agent) => agent.name.toLocaleLowerCase() === name && participant.provider === agent.provider,
  );
  // 远程、待重启或未上报运行时的成员没有可确认的配置，不能借用其他 CLI 的别名。
  const list = local && !local.profilePendingRestart ? lists.get(modelSource(local)) : undefined;
  const id =
    participant.lastModel?.id || local?.model || list?.models.find((model) => model.isDefault)?.id;
  return id ? { id, name: modelDisplayName(id, list) } : undefined;
}
