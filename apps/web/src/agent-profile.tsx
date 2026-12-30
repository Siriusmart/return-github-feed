import { useCallback, useEffect, useId, useRef, useState } from "react";
import { isGoogleAgent, type LocalAgent, type RuntimeProfiles } from "@superhive/protocol";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { confirmAction } from "./confirm-dialog";
import { t } from "./i18n";
import { useReturnFocusOnClose } from "./focus-return";
import { LocalApiError, type LocalAgentsState } from "./local-agents";
import { Select, type SelectOption } from "./select";

export type ClaudeLoginApi = Partial<
  Pick<
    LocalAgentsState,
    | "mode"
    | "hostLabel"
    | "runtimeProfiles"
    | "openRuntimeLogin"
    | "startRuntimeLogin"
    | "runtimeLoginStatus"
    | "cancelRuntimeLogin"
  >
>;

type ProfileApi = Partial<Pick<LocalAgentsState, "runtimeProfiles">>;

const LOGIN_POLL_MS = 1_200;
const TERMINAL_POLL_MS = 2_000;
const TERMINAL_POLL_MAX_MS = 180_000;

export function useProfiles(provider: string, local: ProfileApi) {
  const [profiles, setProfiles] = useState<RuntimeProfiles>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const load = local.runtimeProfiles;
  const supported = provider === "claude" || isGoogleAgent(provider);
  const [loading, setLoading] = useState(supported && !!load);
  useEffect(() => {
    if (!supported || !load) return;
    let cancelled = false;
    setError(undefined);
    setLoading(true);
    load(provider)
      .then(
        (result) => {
          if (!cancelled) setProfiles(result.profiles);
        },
        (reason: unknown) => {
          if (cancelled) return;
          if (
            reason instanceof LocalApiError &&
            (reason.status === 404 || (isGoogleAgent(provider) && reason.status === 400))
          )
            setProfiles(undefined);
          else setError(reason instanceof Error ? reason.message : String(reason));
        },
      )
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [provider, load, revision, supported]);
  return {
    profiles: supported && profiles?.provider === provider ? profiles : undefined,
    loading: supported && !!load && loading,
    error,
    reload: () => setRevision((n) => n + 1),
    setProfiles,
  };
}

export function profileLabel(data: RuntimeProfiles, id: string): string {
  if (id === "default")
    return t("跟随默认（{0}）", { 0: profileLabel(data, data.hiveDefault ?? "cli") });
  if (isGoogleAgent(data.provider)) {
    if (id === "cli") return t("沿用 CLI");
    if (id === "official") return t("当前 Google 登录");
  }
  if (id === "cli") return t("终端配置");
  if (id === "official") return t("官方订阅");
  return data.profiles.find((item) => item.id === id)?.name ?? t("配置已失效");
}

export function needsClaudeLogin(data: RuntimeProfiles, value: string) {
  return (
    (value === "default" ? data.hiveDefault : value) === "official" && data.official?.login === "no"
  );
}

export function independentSession(agent: LocalAgent) {
  return (
    !!agent.profilePendingRestart ||
    (!!agent.resolvedProfileId && agent.resolvedProfileId !== "cli")
  );
}

export type ClaudeLoginPhase =
  "idle" | "starting" | "pending" | "terminal" | "remote" | "failed" | "timed_out";

export type ClaudeLoginState = {
  phase: ClaudeLoginPhase;
  target?: string;
  error?: string;
  notice?: string;
  checking?: boolean;
};

/**
 * 在三处「官方订阅」入口共用的登录状态机：
 * 选中未登录的官方订阅后直接拉起本机浏览器登录并轮询结果，登完自动识别并交由调用方接着切换；
 * 浏览器没打开或超时可退回「在终端登录」；页面开在别的设备上时提示去运行 Hive 的电脑登录。
 */
export function useClaudeOfficialLogin({
  api,
  onProfilesUpdate,
  onLoggedIn,
}: {
  api: ClaudeLoginApi;
  onProfilesUpdate?: (next: RuntimeProfiles) => void;
  onLoggedIn?: (target: string | undefined, next: RuntimeProfiles) => void;
}) {
  const [state, setState] = useState<ClaudeLoginState>({ phase: "idle" });
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);
  const apiRef = useRef(api);
  apiRef.current = api;
  const callbacksRef = useRef({ onProfilesUpdate, onLoggedIn });
  callbacksRef.current = { onProfilesUpdate, onLoggedIn };
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const finishSuccess = useCallback(
    async (attempt: number, target: string | undefined, fresh?: RuntimeProfiles) => {
      // 同步推进 attemptRef，避免手动「检查登录状态」与自动轮询并发完成时重复回调、叠出两个确认框
      if (attempt !== attemptRef.current) return;
      attemptRef.current += 1;
      let resolved = fresh;
      if (!resolved && apiRef.current.runtimeProfiles) {
        try {
          resolved = (await apiRef.current.runtimeProfiles("claude")).profiles;
        } catch {
          // 下面交由调用方或提示重试
        }
      }
      if (!mountedRef.current) return;
      setState({ phase: "idle" });
      if (resolved) {
        callbacksRef.current.onProfilesUpdate?.(resolved);
        callbacksRef.current.onLoggedIn?.(target, resolved);
      }
    },
    [],
  );

  const openTerminal = useCallback(async (targetOverride?: string) => {
    const target = targetOverride ?? stateRef.current.target;
    const attempt = ++attemptRef.current;
    void apiRef.current.cancelRuntimeLogin?.("claude").catch(() => undefined);
    if (!apiRef.current.openRuntimeLogin) {
      setState({
        phase: "failed",
        ...(target !== undefined ? { target } : {}),
        error: t("请先在设置 → Agent 运行时 → Claude Code → 接入，登录官方订阅。"),
      });
      return;
    }
    setState({
      phase: "terminal",
      ...(target !== undefined ? { target } : {}),
      notice: t("正在打开终端…"),
    });
    try {
      await apiRef.current.openRuntimeLogin("claude");
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      setState({
        phase: "terminal",
        ...(target !== undefined ? { target } : {}),
        notice: t("已打开终端，完成登录后会自动继续。"),
      });
    } catch (reason) {
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      if (reason instanceof LocalApiError && reason.code === "LOCAL_ONLY") {
        setState({ phase: "remote", ...(target !== undefined ? { target } : {}) });
        return;
      }
      setState({
        phase: "failed",
        ...(target !== undefined ? { target } : {}),
        error: reason instanceof Error ? reason.message : String(reason),
      });
    }
  }, []);

  const start = useCallback(
    async (target?: string, options?: { reopen?: boolean }) => {
      const attempt = ++attemptRef.current;
      if (apiRef.current.mode === "device") {
        setState({ phase: "remote", ...(target !== undefined ? { target } : {}) });
        return;
      }
      if (!apiRef.current.startRuntimeLogin) {
        if (apiRef.current.openRuntimeLogin) {
          await openTerminal(target);
        } else {
          setState({
            phase: "failed",
            ...(target !== undefined ? { target } : {}),
            error: t("请先在设置 → Agent 运行时 → Claude Code → 接入，登录官方订阅。"),
          });
        }
        return;
      }
      setState({ phase: "starting", ...(target !== undefined ? { target } : {}) });
      try {
        const result = await apiRef.current.startRuntimeLogin("claude", options);
        if (!mountedRef.current || attempt !== attemptRef.current) return;
        const { session } = result;
        if (session.state === "succeeded") {
          await finishSuccess(attempt, target, result.profiles);
          return;
        }
        if (session.state === "pending") {
          setState({ phase: "pending", ...(target !== undefined ? { target } : {}) });
          return;
        }
        if (session.state === "timed_out") {
          setState({
            phase: "timed_out",
            ...(target !== undefined ? { target } : {}),
            ...(session.error ? { error: session.error } : {}),
          });
          return;
        }
        if (session.state === "cancelled") {
          setState({ phase: "idle" });
          return;
        }
        setState({
          phase: "failed",
          ...(target !== undefined ? { target } : {}),
          ...(session.error ? { error: session.error } : {}),
        });
      } catch (reason) {
        if (!mountedRef.current || attempt !== attemptRef.current) return;
        if (reason instanceof LocalApiError && reason.code === "LOCAL_ONLY") {
          setState({ phase: "remote", ...(target !== undefined ? { target } : {}) });
          return;
        }
        setState({
          phase: "failed",
          ...(target !== undefined ? { target } : {}),
          error: reason instanceof Error ? reason.message : String(reason),
        });
      }
    },
    [finishSuccess, openTerminal],
  );

  const reopen = useCallback(() => {
    void start(stateRef.current.target, { reopen: true });
  }, [start]);

  const cancel = useCallback(() => {
    attemptRef.current += 1;
    setState({ phase: "idle" });
    void apiRef.current.cancelRuntimeLogin?.("claude").catch(() => undefined);
  }, []);

  const dismiss = useCallback(() => {
    attemptRef.current += 1;
    setState({ phase: "idle" });
  }, []);

  const checkNow = useCallback(async () => {
    const target = stateRef.current.target;
    const attempt = attemptRef.current;
    if (!apiRef.current.runtimeProfiles) return;
    setState((current) => ({ ...current, checking: true }));
    try {
      const result = await apiRef.current.runtimeProfiles("claude");
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      if (result.profiles.official?.login !== "no") {
        await finishSuccess(attempt, target, result.profiles);
        return;
      }
      setState((current) => ({
        ...current,
        checking: false,
        notice: t("还没检测到已登录的官方订阅，完成登录后再点一次。"),
      }));
    } catch (reason) {
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      setState((current) => ({
        ...current,
        checking: false,
        notice: reason instanceof Error ? reason.message : String(reason),
      }));
    }
  }, [finishSuccess]);

  // 浏览器登录轮询
  useEffect(() => {
    if (state.phase !== "pending") return;
    const pollStatus = apiRef.current.runtimeLoginStatus;
    if (!pollStatus) return;
    const attempt = attemptRef.current;
    const target = state.target;
    let stopped = false;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (stopped || inFlight || attempt !== attemptRef.current) return;
      inFlight = true;
      void pollStatus("claude")
        .then(
          async (result) => {
            if (stopped || !mountedRef.current || attempt !== attemptRef.current) return;
            const { session } = result;
            if (session.state === "succeeded") {
              stopped = true;
              await finishSuccess(attempt, target, result.profiles);
            } else if (session.state === "timed_out") {
              stopped = true;
              setState({
                phase: "timed_out",
                ...(target !== undefined ? { target } : {}),
                ...(session.error ? { error: session.error } : {}),
              });
            } else if (session.state === "failed") {
              stopped = true;
              setState({
                phase: "failed",
                ...(target !== undefined ? { target } : {}),
                ...(session.error ? { error: session.error } : {}),
              });
            } else if (session.state === "cancelled" || session.state === "idle") {
              stopped = true;
              setState({ phase: "idle" });
            }
          },
          () => {
            // 临时网络抖动等下一次轮询
          },
        )
        .finally(() => {
          inFlight = false;
        });
    }, LOGIN_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [state.phase, state.target, finishSuccess]);

  // 退回「在终端登录」后的自动识别轮询（最多 3 分钟，避免页面常开持续拉起钥匙串检查进程）
  useEffect(() => {
    if (state.phase !== "terminal") return;
    const pollProfiles = apiRef.current.runtimeProfiles;
    if (!pollProfiles) return;
    const attempt = attemptRef.current;
    const target = state.target;
    const startedAt = Date.now();
    let stopped = false;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (stopped || inFlight || attempt !== attemptRef.current) return;
      if (Date.now() - startedAt >= TERMINAL_POLL_MAX_MS) {
        stopped = true;
        window.clearInterval(timer);
        setState((current) =>
          current.phase === "terminal"
            ? {
                ...current,
                notice: t("自动检测已暂停，在终端完成登录后点「检查登录状态」即可。"),
              }
            : current,
        );
        return;
      }
      inFlight = true;
      void pollProfiles("claude")
        .then(
          async (result) => {
            if (stopped || !mountedRef.current || attempt !== attemptRef.current) return;
            if (result.profiles.official?.login !== "no") {
              stopped = true;
              await finishSuccess(attempt, target, result.profiles);
            }
          },
          () => undefined,
        )
        .finally(() => {
          inFlight = false;
        });
    }, TERMINAL_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [state.phase, state.target, finishSuccess]);

  return {
    state,
    active: state.phase !== "idle",
    busy: state.phase === "starting" || state.phase === "pending" || Boolean(state.checking),
    start,
    reopen,
    cancel,
    dismiss,
    openTerminal,
    checkNow,
  };
}

export type ClaudeOfficialLoginController = ReturnType<typeof useClaudeOfficialLogin>;

export function ClaudeOfficialLoginStatus({
  login,
  canOpenTerminal,
  hostLabel,
}: {
  login: ClaudeOfficialLoginController;
  canOpenTerminal: boolean;
  hostLabel?: string | undefined;
}) {
  const { state } = login;
  if (state.phase === "idle") return null;

  if (state.phase === "starting" || state.phase === "pending") {
    return (
      <div className="claude-login-status" role="status" aria-live="polite">
        <div className="claude-login-status-text">
          <span className="runtime-spinner" aria-hidden="true" />
          <span>
            {state.phase === "starting" ? t("正在打开浏览器登录…") : t("等你在浏览器里登录…")}
          </span>
        </div>
        <div className="claude-login-status-actions">
          <Button
            size="sm"
            variant="ghost"
            disabled={state.phase === "starting"}
            onClick={login.reopen}
          >
            {t("重新打开")}
          </Button>
          {canOpenTerminal && (
            <Button
              size="sm"
              variant="ghost"
              disabled={state.phase === "starting"}
              onClick={() => void login.openTerminal()}
            >
              {t("在终端登录")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={state.phase === "starting"}
            onClick={login.cancel}
          >
            {t("取消")}
          </Button>
        </div>
      </div>
    );
  }

  if (state.phase === "terminal") {
    return (
      <div className="claude-login-status" role="status" aria-live="polite">
        <div className="claude-login-status-text">
          <span className="runtime-spinner" aria-hidden="true" />
          <span>{state.notice ?? t("已打开终端，完成登录后会自动继续。")}</span>
        </div>
        <div className="claude-login-status-actions">
          <Button
            size="sm"
            variant="ghost"
            loading={Boolean(state.checking)}
            onClick={() => void login.checkNow()}
          >
            {t("检查登录状态")}
          </Button>
          <Button size="sm" variant="ghost" onClick={login.cancel}>
            {t("取消")}
          </Button>
        </div>
      </div>
    );
  }

  if (state.phase === "remote") {
    return (
      <div className="claude-login-status warn" role="status" aria-live="polite">
        <div className="claude-login-status-text">
          <Icon name="info" size={16} />
          <span>
            {state.notice ??
              t("请在 {0} 上登录官方订阅，因为登录页只会在那台电脑上打开。", {
                0: hostLabel ?? t("运行 Hive 的电脑"),
              })}
          </span>
        </div>
        <div className="claude-login-status-actions">
          <Button
            size="sm"
            variant="ghost"
            loading={Boolean(state.checking)}
            onClick={() => void login.checkNow()}
          >
            {t("检查登录状态")}
          </Button>
          <Button size="sm" variant="ghost" onClick={login.dismiss}>
            {t("取消")}
          </Button>
        </div>
      </div>
    );
  }

  const timedOut = state.phase === "timed_out";
  return (
    <div className="claude-login-status error" role="alert">
      <div className="claude-login-status-text">
        <Icon name="alert" size={16} />
        <span>
          {state.error ??
            (timedOut
              ? t("等待浏览器登录超时，请重新打开登录页，或改用「在终端登录」。")
              : t("没能在浏览器中完成登录，请重试或改用「在终端登录」。"))}
        </span>
      </div>
      <div className="claude-login-status-actions">
        <Button size="sm" variant="ghost" onClick={login.reopen}>
          {timedOut ? t("重新打开") : t("重试")}
        </Button>
        {canOpenTerminal && (
          <Button size="sm" variant="ghost" onClick={() => void login.openTerminal()}>
            {t("在终端登录")}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={login.dismiss}>
          {t("取消")}
        </Button>
      </div>
    </div>
  );
}

export function ProfilePicker({
  data,
  value,
  onChange,
  disabled = false,
  asDefault = false,
  google = isGoogleAgent(data?.provider),
  remoteDevice = false,
}: {
  data: RuntimeProfiles | undefined;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  asDefault?: boolean;
  google?: boolean;
  remoteDevice?: boolean;
}) {
  const id = useId();
  const field = useRef<HTMLDivElement>(null);
  const trigger = () => field.current?.querySelector<HTMLButtonElement>('button[role="combobox"]');
  const refocusAfterSave = useReturnFocusOnClose(disabled, trigger);
  return (
    <div
      ref={field}
      className="agent-settings-field launch-field"
      role="group"
      aria-labelledby={id}
    >
      <span id={id}>{asDefault ? t("Hive 默认配置") : google ? t("认证方式") : t("使用配置")}</span>
      <Select
        aria-labelledby={id}
        value={value}
        invalid={!!data && needsClaudeLogin(data, value)}
        options={
          data
            ? profileOptions(data, value, asDefault, remoteDevice)
            : [{ value, label: t("加载中…") }]
        }
        onChange={(next) => {
          // 统一下拉先通知选中项，随后才关闭。确认框要把焦点交还给按钮，而非即将卸载的过滤框。
          trigger()?.focus({ preventScroll: true });
          refocusAfterSave(id);
          onChange(next);
        }}
        disabled={disabled || !data}
        filterLabel={t("过滤配置")}
        menuMinWidth={240}
      />
    </div>
  );
}

function profileOptions(
  data: RuntimeProfiles,
  value: string,
  asDefault: boolean,
  remoteDevice: boolean,
) {
  const option = (id: string): SelectOption => ({
    value: id,
    label: profileLabel(data, id),
    ...(needsClaudeLogin(data, id)
      ? {
          tag: t("未登录"),
          description: remoteDevice
            ? id === "default"
              ? t("官方订阅 · 请到运行 Hive 的电脑上登录")
              : t("请到运行 Hive 的电脑上登录")
            : id === "default"
              ? t("官方订阅 · 未登录，选中后登录")
              : t("未登录，选中后登录"),
        }
      : {}),
  });
  const google = isGoogleAgent(data.provider);
  const options: SelectOption[] = [
    ...(google
      ? [
          option("cli"),
          { ...option("official"), description: t("使用本机已有登录，所有成员共享。") },
        ]
      : [...(!asDefault ? [option("default")] : []), option("official")]),
    ...data.profiles.map((item) => ({
      value: item.id,
      label: item.name,
      ...(google ? { tag: "API" } : {}),
      ...(item.baseUrl ? { description: item.baseUrl } : {}),
    })),
    ...(!google
      ? [{ value: "cli", label: t("终端配置"), description: t("沿用本机 Claude Code 和项目设置") }]
      : []),
  ];
  if (!options.some((item) => item.value === value))
    options.push({ value, label: t("配置已失效"), disabled: true });
  return options;
}

export function HiveToolsPicker({
  value,
  onChange,
  disabled = false,
}: {
  value: NonNullable<LocalAgent["hiveTools"]>;
  onChange: (next: NonNullable<LocalAgent["hiveTools"]>) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const field = useRef<HTMLDivElement>(null);
  const restore = useReturnFocusOnClose(disabled, () =>
    field.current?.querySelector<HTMLButtonElement>('button[role="combobox"]'),
  );
  return (
    <div
      ref={field}
      className="agent-settings-field launch-field"
      role="group"
      aria-labelledby={id}
    >
      <span id={id}>{t("Hive 工具")}</span>
      <Select<"full" | "compact">
        aria-labelledby={id}
        value={value}
        disabled={disabled}
        menuMinWidth={246}
        options={[
          {
            value: "full",
            label: t("完整加载"),
            description: t("加载当前房间可用的全部 Hive 工具。"),
          },
          {
            value: "compact",
            label: t("精简加载"),
            description: t("保留 10 项工具，支持消息、成员、附件、委派、提问和白板。"),
          },
        ]}
        onChange={(next) => {
          restore(id);
          onChange(next);
        }}
      />
    </div>
  );
}

export function ProfileError({ message, reload }: { message: string; reload: () => void }) {
  return (
    <p className="local-agent-error" role="alert">
      {message}{" "}
      <Button variant="link" onClick={reload}>
        {t("重试")}
      </Button>
    </p>
  );
}

export function AgentProfileSettings({
  agent,
  local,
}: {
  agent: LocalAgent;
  local: ProfileApi & ClaudeLoginApi & Pick<LocalAgentsState, "canManage" | "updateSettings">;
}) {
  const { profiles, error, reload, setProfiles } = useProfiles(agent.provider, local);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string>();
  const remoteDevice = local.mode === "device";
  const save = useCallback(
    async (patch: Parameters<LocalAgentsState["updateSettings"]>[1]) => {
      setSaving(true);
      setFailed(undefined);
      try {
        await local.updateSettings(agent.id, patch);
      } catch (reason) {
        setFailed(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setSaving(false);
      }
    },
    [agent.id, local],
  );
  const applySwitch = useCallback(
    async (profileId: string, currentProfiles: RuntimeProfiles) => {
      const resolved = profileId === "default" ? currentProfiles.hiveDefault : profileId;
      if (
        resolved !== agent.resolvedProfileId &&
        !(await confirmAction({
          title: t("将 {0} 切换到「{1}」？", {
            0: agent.name,
            1: profileLabel(currentProfiles, profileId),
          }),
          message: t(
            "切换时使用新配置的默认模型，各房间新开模型会话。当前任务会先完成，聊天记录保留。",
          ),
          confirmLabel: t("切换配置"),
        }))
      )
        return;
      if (profileId !== agent.profileId) await save({ profileId });
    },
    [agent.name, agent.profileId, agent.resolvedProfileId, save],
  );
  const login = useClaudeOfficialLogin({
    api: local,
    onProfilesUpdate: setProfiles,
    onLoggedIn: (target, nextProfiles) => {
      if (target) void applySwitch(target, nextProfiles);
    },
  });
  if (error) return <ProfileError message={error} reload={reload} />;
  if (!profiles?.hiveDefault) return null;
  const google = isGoogleAgent(agent.provider);
  const change = async (profileId: string) => {
    setFailed(undefined);
    if (needsClaudeLogin(profiles, profileId)) {
      await login.start(profileId);
      return;
    }
    if (login.active) login.cancel();
    await applySwitch(profileId, profiles);
  };
  const currentNeedsLogin = needsClaudeLogin(profiles, agent.profileId ?? "cli");
  return (
    <section className="agent-model">
      <div className={google ? "agent-settings-fields" : "agent-settings-field"}>
        <ProfilePicker
          data={profiles}
          value={agent.profileId ?? "cli"}
          onChange={(id) => void change(id)}
          disabled={!local.canManage || saving || login.busy}
          remoteDevice={remoteDevice}
        />
        {google && (
          <HiveToolsPicker
            value={agent.hiveTools ?? "full"}
            disabled={!local.canManage || saving}
            onChange={(hiveTools) => void save({ hiveTools })}
          />
        )}
      </div>
      {login.active ? (
        <ClaudeOfficialLoginStatus
          login={login}
          canOpenTerminal={Boolean(local.openRuntimeLogin) && !remoteDevice}
          hostLabel={local.hostLabel}
        />
      ) : currentNeedsLogin && !failed ? (
        remoteDevice ? (
          <div className="claude-login-status warn" role="alert">
            <div className="claude-login-status-text">
              <Icon name="info" size={16} />
              <span>
                {t("请在 {0} 上登录官方订阅，因为登录页只会在那台电脑上打开。", {
                  0: local.hostLabel ?? t("运行 Hive 的电脑"),
                })}
              </span>
            </div>
            <div className="claude-login-status-actions">
              <Button size="sm" variant="ghost" onClick={reload}>
                {t("检查登录状态")}
              </Button>
            </div>
          </div>
        ) : local.startRuntimeLogin ? (
          <div className="claude-login-status warn" role="alert">
            <div className="claude-login-status-text">
              <Icon name="alert" size={16} />
              <span>{t("官方订阅还没登录，登录完成后才能继续使用。")}</span>
            </div>
            <div className="claude-login-status-actions">
              <Button
                size="sm"
                variant="primary"
                disabled={!local.canManage}
                onClick={() => void login.start(agent.profileId ?? "official")}
              >
                {t("立即登录")}
              </Button>
              {local.openRuntimeLogin && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!local.canManage}
                  onClick={() => void login.openTerminal(agent.profileId ?? "official")}
                >
                  {t("在终端登录")}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <ProfileError
            message={t("请先在设置 → Agent 运行时 → Claude Code → 接入，登录官方订阅。")}
            reload={reload}
          />
        )
      ) : failed ? (
        <p role="alert" className="local-agent-error">
          {failed}
        </p>
      ) : (
        <p className="agent-mcp-hint" role="status">
          {agent.profilePendingRestart
            ? agent.status === "stopped" || agent.status === "crashed"
              ? t("下次启动时切换配置")
              : t("任务完成后切换配置")
            : google
              ? t("更改认证或工具会新开会话，房间聊天保留。")
              : t("切换来源会新开模型会话，保留房间聊天。")}
        </p>
      )}
    </section>
  );
}
