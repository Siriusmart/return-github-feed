import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { LocalAgent, RuntimeLoginRecovery } from "@superhive/protocol";
import { ClaudeOfficialLoginStatus, useClaudeOfficialLogin } from "./agent-profile";
import { Button } from "./button";
import { t } from "./i18n";
import type { LocalAgentsState } from "./local-agents";

/** 只挂在原调用的详情里。登录结果不进入消息、调用记录或自动重试流程。 */
export function LoginRecovery({
  local,
  provider,
  agent,
  settings,
  onSource,
  children,
}: {
  local: LocalAgentsState;
  provider: "claude" | "codex";
  agent: LocalAgent;
  settings: () => void;
  onSource: (() => void) | undefined;
  children: ReactNode;
}) {
  const [profile, setProfile] = useState<RuntimeLoginRecovery | { mode: "error" }>();
  const mode = profile?.mode;
  const [done, setDone] = useState(false);
  const { runtimeLoginRecovery } = local;
  const inspect = useCallback(
    () => runtimeLoginRecovery(provider, agent.id),
    [runtimeLoginRecovery, provider, agent.id],
  );
  useEffect(() => {
    let stopped = false;
    void inspect().then(
      (result) => {
        if (!stopped) setProfile(result);
      },
      () => {
        if (!stopped) setProfile({ mode: "error" });
      },
    );
    return () => {
      stopped = true;
    };
  }, [inspect]);
  function guidance() {
    if (!mode) return t("正在检查成员的接入配置…");
    if (mode === "error") return t("无法确认成员的接入配置，请在运行时设置中检查。");
    if (agent.profilePendingRestart) return t("成员的配置已更改，检查配置并重启成员后再重试。");
    if (mode === "configuration")
      return t("请检查这个成员使用的 API Key、接口地址和环境变量，再手动重试。");
    return provider === "claude"
      ? t("请在本机浏览器中重新登录 Claude Code 官方订阅。")
      : t("请在本机终端中完成 Codex 登录，再返回这里检查。");
  }
  const back = onSource && (
    <Button size="sm" onClick={onSource}>
      {t("返回原消息")}
    </Button>
  );
  return (
    <>
      {!done && (
        <p className="failure-help-text">
          <strong>{t("认证失败")}</strong>
          {guidance()}
        </p>
      )}
      <div className="failure-help-actions">
        {done ? (
          <>
            <span role="status">
              {provider === "claude"
                ? t("登录已完成，请回到原消息手动点「重试」。")
                : t("已检测到本机登录记录。确认终端登录成功后，回到原消息手动点「重试」。")}
            </span>
            {back}
          </>
        ) : profile?.mode === "official" ? (
          provider === "claude" ? (
            <ClaudeRecovery
              local={local}
              inspect={inspect}
              configuration={() => setProfile({ mode: "configuration" })}
              complete={() => setDone(true)}
            />
          ) : (
            <CodexRecovery
              local={local}
              inspect={inspect}
              complete={() => setDone(true)}
              configuration={() => setProfile({ mode: "configuration" })}
              initiallySignedOut={profile.login === "no"}
              back={back}
            />
          )
        ) : mode ? (
          <Button size="sm" onClick={settings}>
            {t("检查配置")}
          </Button>
        ) : null}
        {children}
      </div>
    </>
  );
}

function ClaudeRecovery({
  local,
  inspect,
  configuration,
  complete,
}: {
  local: LocalAgentsState;
  inspect: () => Promise<RuntimeLoginRecovery>;
  configuration: () => void;
  complete: () => void;
}) {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const login = useClaudeOfficialLogin({
    api: {
      ...local,
      // 打开卡片后，用户可能在终端改过配置。每次打开浏览器前重新核对。
      startRuntimeLogin: async (provider, options) => {
        const current = await inspect();
        if (!mounted.current || current.mode === "configuration") {
          if (mounted.current) configuration();
          return { session: { provider, state: "cancelled" } };
        }
        return local.startRuntimeLogin(provider, { ...options, reauthenticate: true });
      },
    },
    onLoggedIn: complete,
  });
  const { phase } = login.state;
  if (phase === "pending" || phase === "starting") {
    return <ClaudeOfficialLoginStatus login={login} canOpenTerminal={false} />;
  }
  return (
    <>
      {phase !== "idle" && (
        <span role="alert">
          {phase === "timed_out" ? t("登录超时，请重新登录。") : t("未能完成登录，请在本机重试。")}
        </span>
      )}
      <Button size="sm" onClick={() => void login.start()}>
        {t("重新登录")}
      </Button>
    </>
  );
}

function CodexRecovery({
  local,
  inspect,
  complete,
  configuration,
  initiallySignedOut,
  back,
}: {
  local: LocalAgentsState;
  inspect: () => Promise<RuntimeLoginRecovery>;
  complete: () => void;
  configuration: () => void;
  initiallySignedOut: boolean;
  back: ReactNode;
}) {
  const [phase, setPhase] = useState<"idle" | "opening" | "waiting" | "failed" | "timeout">("idle");
  const [notice, setNotice] = useState<string>();
  const [checking, setChecking] = useState(false);
  const attempt = useRef(0);
  const canDetectNewLogin = useRef(false);
  const inFlight = useRef(false);
  useEffect(
    () => () => {
      attempt.current++;
    },
    [],
  );
  const start = async () => {
    const id = ++attempt.current;
    setPhase("opening");
    setNotice(undefined);
    try {
      // 终端不回报退出状态。旧登录记录即使过期或用户取消也会留在磁盘或钥匙串里。
      // 仅在进卡和打开终端前都明确没有记录时，复检才足以判断出现了新记录。
      const before = await inspect();
      if (attempt.current !== id) return;
      if (before.mode === "configuration") return configuration();
      canDetectNewLogin.current = initiallySignedOut && before.login === "no";
      await local.openRuntimeLogin("codex");
      if (attempt.current === id) setPhase("waiting");
    } catch {
      if (attempt.current === id) setPhase("failed");
    }
  };
  const check = useCallback(async () => {
    if (inFlight.current) return;
    const id = attempt.current;
    inFlight.current = true;
    setChecking(true);
    try {
      const result = await inspect();
      if (attempt.current !== id) return;
      if (result.mode === "configuration") configuration();
      else if (result.login !== "yes")
        setNotice(t("还没检测到已登录的官方订阅，完成登录后再点一次。"));
      else if (canDetectNewLogin.current) complete();
      else
        setNotice(t("检测到的可能是旧登录记录。请以终端结果为准，确认成功后回到原消息手动重试。"));
    } catch {
      if (attempt.current === id) setNotice(t("无法检查登录状态，请稍后再试。"));
    } finally {
      if (attempt.current === id) {
        inFlight.current = false;
        setChecking(false);
      }
    }
  }, [inspect, configuration, complete]);
  // 等待界面出现时就要能接住从终端切回的首次焦点，避免错过自动复检。
  useLayoutEffect(() => {
    if (phase !== "waiting") return;
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [phase, check]);
  useEffect(() => {
    if (phase !== "waiting") return;
    const timeout = window.setTimeout(() => {
      setNotice(t("自动检测已暂停，在终端完成登录后点「检查登录状态」即可。"));
      setPhase("timeout");
    }, 180_000);
    return () => window.clearTimeout(timeout);
  }, [phase]);
  const loginButton = (
    <Button
      size="sm"
      loading={phase === "opening"}
      disabled={checking}
      onClick={() => void start()}
    >
      {t("重新登录")}
    </Button>
  );
  if (phase === "waiting" || phase === "timeout") {
    return (
      <>
        {notice && <span role="status">{notice}</span>}
        {loginButton}
        <Button size="sm" loading={checking} onClick={() => void check()}>
          {t("检查登录状态")}
        </Button>
        <Button
          size="sm"
          onClick={() => {
            attempt.current++;
            inFlight.current = false;
            setChecking(false);
            setPhase("idle");
          }}
        >
          {t("停止检测")}
        </Button>
        {back}
      </>
    );
  }
  return (
    <>
      {phase === "failed" && <span role="alert">{t("未能完成登录，请在本机重试。")}</span>}
      {loginButton}
    </>
  );
}
