import { useEffect, useId, useRef, useState } from "react";
import type {
  RuntimeCredentialEffect,
  RuntimeCredentialField,
  RuntimeCredentialFieldInfo,
  RuntimeCredentialProvider,
  RuntimeProfileProvider,
  UpdateRuntimeCredentialsRequest,
} from "@superhive/protocol";
import { isGoogleAgent } from "@superhive/protocol";
import { Icon } from "./app-icons";
import { t } from "./i18n";
import type { LocalAgentsState, RuntimeCredentialsWithAgents } from "./local-agents";
import { Button, IconButton } from "./button";
import { ControlRow } from "./control-row";
import { Input, ReadonlyValue } from "./input";

/**
 * 运行时接口地址与密钥的一行（Agent CLI 配置面板「接入」里正在用的那套供应商下面）：
 * 读写的是 CLI 自己的全局配置，同一运行时的 Agent 和终端里的 CLI 一起变（详情页顶上已写明）。
 * 默认打码；点眼睛显示完整值，30 秒后自动收起；「修改」就地换成输入框，保存即写入（原文件先备份）。
 * 值只在这个组件的状态里，不进聊天、不经过 Agent。
 */

export type RuntimeCredentialsApi = Pick<
  LocalAgentsState,
  "revealRuntimeCredential" | "updateRuntimeCredentials" | "act"
>;

export const REVEAL_MS = 30_000;

export const RUNTIME_LABELS: Record<RuntimeCredentialProvider, string> = {
  bee: "Bee",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "opencode",
  omp: "omp",
  openclaw: "OpenClaw",
  copilot: "Copilot CLI",
};

/**
 * Hive 内置的运行时（Bee）：配置在 Hive 自己的 ~/.superhive/bee，和终端里的 CLI 无关，
 * 文案里不说「会影响终端里的 …」，改 key 也不用先确认
 */
export function isBuiltinRuntime(provider: string): boolean {
  return provider === "bee";
}

/** 有运行时设置页的 CLI。agy 和 Gemini 只管理独立 API 配置。 */
export function hasRuntimeConfig(tool: string): tool is RuntimeProfileProvider {
  return isGoogleAgent(tool) || Object.hasOwn(RUNTIME_LABELS, tool);
}

const fieldLabel = (field: RuntimeCredentialField) =>
  field === "baseUrl" ? t("接口地址（base URL）") : "API key";

const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** 改完配置后的提示：按运行时说明要不要重启，常驻的给一键重启用这个运行时的本机 Agent；钉在详情页底部 */
export function RestartNotice({
  api,
  provider,
  effect,
  agents,
  onDismiss,
  revision,
  onlyIfRestartNeeded = false,
}: {
  api: Pick<RuntimeCredentialsApi, "act">;
  provider: RuntimeCredentialProvider;
  effect: RuntimeCredentialEffect;
  agents: RuntimeCredentialsWithAgents["agents"];
  onDismiss?: () => void;
  /** 又存了一次（计数）：上一次「已重启」的结果不作数了。不用 key 换掉整条，免得焦点在条上的按钮时掉到页面最外层 */
  revision?: number;
  /** 只在还要重启时显示：最近一次保存失败了，再留着绿色「已保存」和红字「保存失败」对着看就矛盾了 */
  onlyIfRestartNeeded?: boolean;
}) {
  const [restarting, setRestarting] = useState(false);
  const [restartResult, setRestartResult] = useState<string>();
  useEffect(() => setRestartResult(undefined), [revision]);
  const label = RUNTIME_LABELS[provider];
  const live = agents.filter((agent) => agent.status !== "stopped");
  const needsRestart = effect === "restart" && live.length > 0 && !restartResult;
  if (onlyIfRestartNeeded && !needsRestart) return null;

  const restart = async () => {
    setRestarting(true);
    setRestartResult(undefined);
    const failed: string[] = [];
    for (const agent of live) {
      try {
        await api.act(agent.id, "restart");
      } catch {
        failed.push(agent.name);
      }
    }
    setRestarting(false);
    setRestartResult(
      failed.length
        ? t("这些 Agent 没能重启：{0}", { 0: failed.join(t("、")) })
        : t("已重启 {0} 个 Agent", { 0: live.length }),
    );
  };

  return (
    <div className={`runtime-restart-bar ${needsRestart ? "warn" : ""}`} role="status">
      <Icon name={needsRestart ? "alert" : "check"} size={16} />
      <div className="runtime-restart-text">
        <p>{savedMessage(effect, agents, label)}</p>
        {restartResult && <p className="runtime-restart-result">{restartResult}</p>}
      </div>
      {effect === "restart" && live.length > 0 && (
        <Button
          size="sm"
          variant={needsRestart ? "primary" : "secondary"}
          loading={restarting}
          onClick={() => void restart()}
        >
          {t("重启这 {0} 个 Agent", { 0: live.length })}
        </Button>
      )}
      {onDismiss && (
        <IconButton size="sm" label={t("关闭提示")} onClick={onDismiss}>
          <Icon name="close" size={16} />
        </IconButton>
      )}
    </div>
  );
}

/** 保存后怎么生效：按运行时实际的运行方式写 */
function savedMessage(
  effect: RuntimeCredentialEffect,
  agents: RuntimeCredentialsWithAgents["agents"],
  label: string,
): string {
  const names = agents.map((agent) => agent.name).join(t("、"));
  if (label === RUNTIME_LABELS.bee) return t("已保存，不用重启：Bee Agent 从下一轮起就用新值。");
  if (effect === "nextTurn") {
    return t("已保存，不用重启：{0} Agent 从下一轮起就用新值，终端里新开的 {0} 也一样。", {
      0: label,
    });
  }
  if (effect === "gateway") {
    return t(
      "已保存。OpenClaw Agent 每一轮都新起进程，但默认经 OpenClaw gateway 执行；没生效的话，在终端运行 openclaw gateway restart 重启 gateway。",
    );
  }
  return agents.length
    ? t("已保存。{0} 的 Agent 是常驻进程，需要重启才生效：{1}", { 0: label, 1: names })
    : t("已保存。这台电脑上还没有用 {0} 的 Agent；终端里新开的 {0} 会直接用新值。", {
        0: label,
      });
}

export function CredentialRow({
  api,
  provider,
  field,
  info,
  onSaved,
  afterSave,
}: {
  api: RuntimeCredentialsApi;
  provider: RuntimeCredentialProvider;
  field: RuntimeCredentialField;
  info: RuntimeCredentialFieldInfo;
  onSaved: (next: RuntimeCredentialsWithAgents) => void;
  /** CLI 的配置写好以后再做的事：正在用的是存下的一套供应商时，把那一套也改掉 */
  afterSave?: (input: UpdateRuntimeCredentialsRequest) => Promise<unknown>;
}) {
  const [revealed, setRevealed] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inputRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const labelId = useId();
  const name = fieldLabel(field);

  // 完整值 30 秒后自动收起
  useEffect(() => {
    if (revealed === undefined) return;
    const timer = window.setTimeout(() => setRevealed(undefined), REVEAL_MS);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const reveal = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setRevealed((await api.revealRuntimeCredential(provider, field)) ?? "");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    setEditing(false);
    setDraft("");
    setError(undefined);
    requestAnimationFrame(() => editRef.current?.focus());
  };

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const input: UpdateRuntimeCredentialsRequest =
        field === "baseUrl" ? { baseUrl: draft.trim() } : { apiKey: draft.trim() };
      const next = await api.updateRuntimeCredentials(provider, input);
      await afterSave?.(input).catch(() => undefined);
      setEditing(false);
      setDraft("");
      setRevealed(undefined);
      onSaved(next);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const valid =
    field === "baseUrl"
      ? /^https?:\/\/\S+$/.test(draft.trim())
      : /^[\x21-\x7e]+$/.test(draft.trim());

  return (
    <div className="runtime-field" role="group" aria-labelledby={labelId}>
      <span className="runtime-field-label" id={labelId}>
        {name}
      </span>
      <div className="runtime-field-control">
        {editing ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (valid) void save();
            }}
          >
            <ControlRow size="sm">
              <Input
                ref={inputRef}
                type={field === "apiKey" ? "password" : "url"}
                aria-label={t("新的 {0}", { 0: name })}
                autoComplete="off"
                spellCheck={false}
                placeholder={field === "baseUrl" ? "https://" : t("粘贴新的 API key")}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.stopPropagation();
                    cancel();
                  }
                }}
              />
              <Button onClick={cancel}>{t("取消")}</Button>
              <Button type="submit" variant="primary" disabled={!valid} loading={busy}>
                {t("保存")}
              </Button>
            </ControlRow>
          </form>
        ) : (
          <ControlRow size="sm">
            <ReadonlyValue
              monospace
              title={t("写在 {0}", { 0: info.location })}
              aria-label={t("{0} 的值", { 0: name })}
            >
              {revealed !== undefined ? revealed : (info.masked ?? t("未设置"))}
            </ReadonlyValue>
            {info.set && (
              <IconButton
                size="sm"
                variant="secondary"
                label={
                  revealed !== undefined
                    ? t("隐藏 {0}", { 0: name })
                    : t("显示完整的 {0}", { 0: name })
                }
                tooltip={revealed !== undefined ? t("隐藏") : t("显示完整值，30 秒后自动隐藏")}
                aria-pressed={revealed !== undefined}
                loading={busy}
                onClick={() => (revealed !== undefined ? setRevealed(undefined) : void reveal())}
              >
                <Icon name={revealed !== undefined ? "eye-off" : "eye"} size={16} />
              </IconButton>
            )}
            {info.editable && (
              <Button
                size="sm"
                ref={editRef}
                onClick={() => {
                  setEditing(true);
                  setError(undefined);
                }}
              >
                {t("修改")}
              </Button>
            )}
          </ControlRow>
        )}
        {info.note && <small className="runtime-field-note">{info.note}</small>}
        {info.shadowedBy && (
          <small className="runtime-field-note warn" role="note">
            {t("被 {0} 覆盖，改这里不生效", { 0: info.shadowedBy })}
          </small>
        )}
        {error && <p className="settings-note error">{error}</p>}
      </div>
    </div>
  );
}
