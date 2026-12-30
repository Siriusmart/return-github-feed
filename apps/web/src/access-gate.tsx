import { useCallback, useEffect, useRef, useState } from "react";
import { serverError } from "./server-text";
import { App } from "./App";
import { serverBase } from "./server-base";
import {
  GUEST_TOKEN_KEY,
  OWNER_TOKEN_KEY,
  OWNER_PASSWORD_MIN,
  fetchAccess,
  formatDeadline,
  insecurePasswordTransport,
  isLocalBrowserHost,
  isOwnerDeviceToken,
  ownerPasswordLogin,
  ownerPasswordSetup,
  ownerSetupValid,
  ownerTokenLogin,
  parseHandoffHash,
  parseInviteHash,
  parseLocalHash,
  exchangeLocalSecret,
  previewInvite,
  redeemHandoff,
  redeemInvite,
  guestRoomsOf,
  type GuestSession,
  type InvitePreview,
} from "./access-api";
import { localized, t, useLocale } from "./i18n";
import { useAppLoadingStatus, useAppReady, useAppReadyFallback } from "./boot-splash";
import { desktopBridge } from "./desktop-bridge";
import { Button } from "./button";
import { Input } from "./input";
import { roomJoinLink } from "./join-link";
import { launchClient } from "./client-launch";

/** 进了房间后等消息快照再收起加载画面；一直等不到（连不上实时通道）也最多盖这么久 */
const APP_READY_FALLBACK_MS = 4_000;

export type GuestAccess = GuestSession;

type GateState =
  | { kind: "loading" }
  | { kind: "owner"; ownerToken?: string }
  | { kind: "guest"; guest: GuestAccess }
  | {
      kind: "redeem";
      token: string;
      preview?: InvitePreview;
      error?: string;
      /** 已经是这个 Hive 的访客，但这个名字在要加入的房间里被占了：换名字加入是另一份身份 */
      previous?: { username: string; token: string };
    }
  | {
      kind: "handoff";
      /** 这台浏览器在这边原来的访客身份（还能用） */
      current: GuestAccess;
      /** 交接码换回来的另一份身份（roomId 已经是要进的房间） */
      handed: GuestSession;
      /** 链接里要打开的房间 */
      roomId?: string;
    }
  | { kind: "setup"; token: string; valid: boolean; alreadyOwner: boolean }
  | {
      kind: "none";
      reason: "no_invite" | "expired" | "revoked" | "unreachable";
      detail?: string;
      /** 设了房主密码：「房主登录」点开是输密码；没设时点开写明去哪设，接入令牌是备用 */
      ownerPassword?: boolean;
    };

const reasonText: Record<Extract<GateState, { kind: "none" }>["reason"], string> = localized(
  () => ({
    no_invite: t("这个房间需要邀请才能进入。请向房主要一个邀请链接。"),
    expired: t("你的访问期限已到。请联系房主续期，或要一个新的邀请链接。"),
    revoked: t("房主已把你移出这个房间。"),
    unreachable: t("无法连接 Hive Server，请确认服务已启动并检查网络。"),
  }),
);

/** 把邀请 / 交接码参数从地址栏去掉，只留房间（保留一次性会话定位参数），避免刷新或分享时再次用到已用过的链接 */
function stripInviteFromHash(roomId: string) {
  const [, query = ""] = window.location.hash.replace(/^#/, "").split("?", 2);
  const next = new URLSearchParams();
  if (query) {
    const params = new URLSearchParams(query);
    const session = params.get("session");
    const sessions = params.get("sessions");
    if (session) next.set("session", session);
    if (sessions) next.set("sessions", sessions);
  }
  const rest = next.toString();
  window.history.replaceState(window.history.state, "", `#${roomId}${rest ? `?${rest}` : ""}`);
}

/** 登录参数用过就从地址栏去掉：刷新、截图、分享时不再带着它 */
function stripLoginFromUrl() {
  const url = new URL(window.location.href);
  url.searchParams.delete("login");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

/** 设置房主密码的一次性链接（终端打印的 ?setup=）：读到就从地址栏去掉 */
function stripSetupFromUrl() {
  const url = new URL(window.location.href);
  url.searchParams.delete("setup");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

/** 设备列表里显示的名字：系统 + 浏览器，够分辨就行 */
export function deviceName(userAgent = navigator.userAgent): string {
  const os = /iPhone/.test(userAgent)
    ? "iPhone"
    : /iPad/.test(userAgent)
      ? "iPad"
      : /Android/.test(userAgent)
        ? "Android"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Mac OS X|Macintosh/.test(userAgent)
            ? "Mac"
            : /Linux/.test(userAgent)
              ? "Linux"
              : t("其他设备");
  const app = /Lark|Feishu/i.test(userAgent)
    ? t("飞书")
    : /MicroMessenger/.test(userAgent)
      ? t("微信")
      : /Edg\//.test(userAgent)
        ? "Edge"
        : /Chrome\//.test(userAgent)
          ? "Chrome"
          : /Firefox\//.test(userAgent)
            ? "Firefox"
            : /Safari\//.test(userAgent)
              ? "Safari"
              : t("浏览器");
  return `${os} · ${app}`;
}

async function ownerLogin(base: string, ticket: string, name: string): Promise<string> {
  const response = await fetch(`${base}/api/owner-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket, deviceName: name }),
  });
  const body = (await response.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!response.ok || !body.token)
    throw new Error(serverError(body) ?? t("登录链接无效或已过期。"));
  return body.token;
}

/**
 * 访问入口：本机房主直接进入；带邀请链接的先兑换成访客会话；
 * 已有访客会话的按会话进入；都没有就提示需要邀请。到期或被移除时回到这里。
 */
const UNREACHABLE_RETRY_MS = 2_000;

export function AccessGate() {
  useLocale();
  const [base] = useState(serverBase);
  const [state, setState] = useState<GateState>({ kind: "loading" });
  const evaluating = useRef(false);
  const reevaluate = useRef(false);

  const evaluate = useCallback(
    async (force = false): Promise<void> => {
      if (evaluating.current) {
        if (force) reevaluate.current = true;
        return;
      }
      evaluating.current = true;
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 8_000);
      const invite = parseInviteHash(window.location.hash);
      const handoff = parseHandoffHash(window.location.hash);
      const localHash = parseLocalHash(window.location.hash);
      const login = new URLSearchParams(window.location.search).get("login") ?? undefined;
      const setup = new URLSearchParams(window.location.search).get("setup") ?? undefined;
      let guestToken = localStorage.getItem(GUEST_TOKEN_KEY) ?? undefined;
      let ownerToken = localStorage.getItem(OWNER_TOKEN_KEY) ?? undefined;
      try {
        // 本机启动链接带来的 #local=<密钥>：立刻从地址栏清掉，再 POST 换成 HttpOnly cookie
        if (localHash.secret) {
          window.history.replaceState(
            window.history.state,
            "",
            localHash.nextHash || `${window.location.pathname}${window.location.search}`,
          );
          const exchanged = await exchangeLocalSecret(base, localHash.secret, controller.signal)
            .then(() => true)
            .catch(() => false);
          if (reevaluate.current) return;
          if (exchanged) {
            localStorage.removeItem(GUEST_TOKEN_KEY);
            localStorage.removeItem(OWNER_TOKEN_KEY);
            guestToken = undefined;
            ownerToken = undefined;
          }
        }
        // 旧版网页在别的电脑上存的是接入令牌原文：先换成房主设备会话，网页不再留着原文。
        // 换不成（Server 是旧版、令牌换过、一时连不上）就照旧用它，下次打开再换
        if (ownerToken && !isOwnerDeviceToken(ownerToken) && !guestToken && !login) {
          const migrated = await ownerTokenLogin(
            base,
            ownerToken,
            deviceName(),
            controller.signal,
          ).catch(() => undefined);
          if (reevaluate.current) return;
          if (migrated && "token" in migrated) {
            localStorage.setItem(OWNER_TOKEN_KEY, migrated.token);
            ownerToken = migrated.token;
          } else if (migrated) {
            // 页面开在 Server 所在电脑上：本来就是房主，用不着令牌
            localStorage.removeItem(OWNER_TOKEN_KEY);
            ownerToken = undefined;
          }
        }
        let access = await fetchAccess(base, guestToken ?? ownerToken, controller.signal);
        if (reevaluate.current) return;
        // 登录链接（二维码、飞书卡片按钮）：这台设备还不是房主时，换一个房主设备会话
        if (login) {
          stripLoginFromUrl();
          if (access.role !== "owner") {
            try {
              ownerToken = await ownerLogin(base, login, deviceName());
              localStorage.removeItem(GUEST_TOKEN_KEY);
              localStorage.setItem(OWNER_TOKEN_KEY, ownerToken);
              access = await fetchAccess(base, ownerToken, controller.signal);
            } catch (reason) {
              setState({
                kind: "none",
                reason: "no_invite",
                detail: reason instanceof Error ? reason.message : String(reason),
              });
              return;
            }
          }
        }
        // 终端打印的设置链接：先设房主密码（链接失效时提示，并给密码登录）
        if (setup) {
          stripSetupFromUrl();
          const valid = await ownerSetupValid(base, setup).catch(() => false);
          setState({
            kind: "setup",
            token: setup,
            valid,
            alreadyOwner: access.role === "owner",
          });
          return;
        }
        // 交接码（别人的本机 Hive 替网页版加入后打开的）：码只能用一次，先从地址栏去掉。
        // 这台浏览器在这边已经是房主就不用它；换不成（过期、用过了）就照常往下走，这台浏览器自己有身份就用自己的
        let handoffProblem: string | undefined;
        if (handoff.code) {
          const room = handoff.roomId ?? "";
          if (room) stripInviteFromHash(room);
          else window.history.replaceState(window.history.state, "", "#");
          if (access.role !== "owner") {
            const handed = await redeemHandoff(base, handoff.code).then(
              (session) => ({ session }),
              (reason: unknown) => ({ reason }),
            );
            if (reevaluate.current) return;
            if ("session" in handed) {
              const session = handed.session;
              const rooms = guestRoomsOf(session);
              const target = rooms.some((item) => item.roomId === handoff.roomId)
                ? handoff.roomId!
                : session.roomId;
              // 这台浏览器在这边已经是另一个能用的访客：不直接顶掉，问一句。不然原来的身份就丢了
              // （它进过的房间回不去），别人也能拼一个自己的交接码发过来，让你之后都用他的名字说话
              if (access.role === "guest" && guestToken && session.token !== guestToken) {
                setState({
                  kind: "handoff",
                  current: { ...access, token: guestToken },
                  handed: { ...session, roomId: target },
                  ...(handoff.roomId ? { roomId: handoff.roomId } : {}),
                });
                return;
              }
              localStorage.setItem(GUEST_TOKEN_KEY, session.token);
              localStorage.setItem("superhive.username", session.username);
              if (target !== handoff.roomId)
                window.history.replaceState(window.history.state, "", `#${target}`);
              setState({ kind: "guest", guest: { ...session, roomId: target } });
              return;
            }
            handoffProblem =
              handed.reason instanceof Error ? handed.reason.message : String(handed.reason);
          }
        }
        if (access.role === "owner") {
          if (invite.token && invite.roomId) stripInviteFromHash(invite.roomId);
          setState({ kind: "owner", ...(ownerToken ? { ownerToken } : {}) });
          return;
        }
        if (access.role === "guest" && guestToken) {
          const current = { ...access, token: guestToken };
          const rooms = guestRoomsOf(current);
          // 已经是访客的人打开别的房间的邀请：把房间加到现在的身份上（名字不变），不用再填名字
          if (invite.token && access.kind === "human") {
            const joined = await redeemInvite(base, invite.token, access.username, guestToken).then(
              (session) => ({ session }),
              (reason: unknown) => ({ reason }),
            );
            if (reevaluate.current) return;
            if ("session" in joined) {
              const session = joined.session;
              localStorage.setItem(GUEST_TOKEN_KEY, session.token);
              stripInviteFromHash(session.roomId);
              setState({ kind: "guest", guest: session });
              return;
            }
            // 本来就在这个房间里：邀请过没过期都不要紧，直接进去
            const inRoom = rooms.some((room) => room.roomId === invite.roomId);
            if (!inRoom) {
              const preview = await previewInvite(base, invite.token).catch(() => undefined);
              if (reevaluate.current) return;
              const reason = joined.reason;
              setState({
                kind: "redeem",
                token: invite.token,
                ...(preview ? { preview } : {}),
                error: reason instanceof Error ? reason.message : String(reason),
                previous: { username: access.username, token: guestToken },
              });
              return;
            }
          }
          const target =
            invite.roomId && rooms.some((room) => room.roomId === invite.roomId)
              ? invite.roomId
              : access.roomId;
          if (invite.token) stripInviteFromHash(target);
          setState({ kind: "guest", guest: { ...current, roomId: target } });
          return;
        }
        if (invite.token) {
          const preview = await previewInvite(base, invite.token).catch(() => undefined);
          setState({ kind: "redeem", token: invite.token, ...(preview ? { preview } : {}) });
          return;
        }
        setState({
          kind: "none",
          reason: access.role === "none" ? access.reason : "no_invite",
          ...(handoffProblem ? { detail: handoffProblem } : {}),
          ...(access.role === "none" && access.ownerPassword ? { ownerPassword: true } : {}),
        });
      } catch (reason) {
        if (reevaluate.current) return;
        setState({
          kind: "none",
          reason: "unreachable",
          detail: controller.signal.aborted
            ? t("等待 Hive Server 响应超时，请确认服务已启动并检查网络。")
            : reason instanceof Error
              ? reason.message
              : String(reason),
        });
      } finally {
        window.clearTimeout(timeout);
        evaluating.current = false;
        if (reevaluate.current) {
          reevaluate.current = false;
          void evaluate();
        }
      }
    },
    [base],
  );

  useEffect(() => {
    void evaluate();
  }, [evaluate]);

  // 已经开着页面时在地址栏换成另一个邀请链接（只改了 # 后面，页面不重新载入）：照样去兑换
  useEffect(() => {
    const onHashChange = () => {
      if (
        parseInviteHash(window.location.hash).token ||
        parseHandoffHash(window.location.hash).code
      )
        void evaluate(true);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [evaluate]);

  // 连不上通常是 Server 正在重启（开发时代码更新、升级）：自动重试，恢复后直接进入，不用手动刷新
  const unreachable = state.kind === "none" && state.reason === "unreachable";
  useEffect(() => {
    if (!unreachable) return;
    const timer = window.setInterval(() => void evaluate(), UNREACHABLE_RETRY_MS);
    return () => window.clearInterval(timer);
  }, [evaluate, unreachable]);

  const entered = state.kind === "owner" || state.kind === "guest";
  // 登录、邀请、没有权限这些页面本身就是首屏，画出来就收起加载画面；进房间的由 App 在消息到了时收起
  useAppReady(state.kind !== "loading" && !entered);
  useAppReadyFallback(entered && Boolean(desktopBridge()), APP_READY_FALLBACK_MS);
  useAppLoadingStatus({ phase: "connecting" });

  if (state.kind === "loading") return null;
  if (state.kind === "owner") {
    return <App {...(state.ownerToken ? { ownerToken: state.ownerToken } : {})} />;
  }
  if (state.kind === "guest") {
    // 换成另一份身份（换名字加入）就整个重来；同一份身份多了房间不重来，App 自己切过去
    return (
      <App
        key={state.guest.token}
        guest={state.guest}
        onAccessLost={(reason) => setState({ kind: "none", reason })}
      />
    );
  }
  return (
    <div className="login-shell">
      <main className="login-card access-card">
        <section className="login-form-panel">
          {state.kind === "setup" ? (
            <SetupPasswordForm
              valid={state.valid}
              onSubmit={async (password) => {
                const token = await ownerPasswordSetup(base, state.token, password, deviceName());
                // 在 Server 所在电脑上打开的本来就是房主：不换成设备会话，免得本机能力被收窄
                if (!state.alreadyOwner) {
                  localStorage.removeItem(GUEST_TOKEN_KEY);
                  localStorage.setItem(OWNER_TOKEN_KEY, token);
                }
                await evaluate(true);
              }}
              onSkip={() => void evaluate(true)}
            />
          ) : state.kind === "handoff" ? (
            <HandoffChoice
              current={state.current.username}
              handed={state.handed.username}
              onKeep={() => {
                const current = state.current;
                const rooms = guestRoomsOf(current);
                const target =
                  state.roomId && rooms.some((item) => item.roomId === state.roomId)
                    ? state.roomId
                    : current.roomId;
                stripInviteFromHash(target);
                setState({ kind: "guest", guest: { ...current, roomId: target } });
              }}
              onSwitch={() => {
                const handed = state.handed;
                localStorage.setItem(GUEST_TOKEN_KEY, handed.token);
                localStorage.setItem("superhive.username", handed.username);
                stripInviteFromHash(handed.roomId);
                setState({ kind: "guest", guest: handed });
              }}
            />
          ) : state.kind === "redeem" ? (
            <RedeemForm
              preview={state.preview}
              error={state.error}
              previousName={state.previous?.username}
              onSubmit={async (username) => {
                try {
                  // 同名的还是同一个人：带上现在的令牌，房间加到原来的身份上
                  const session = await redeemInvite(
                    base,
                    state.token,
                    username,
                    state.previous?.token,
                  );
                  localStorage.setItem(GUEST_TOKEN_KEY, session.token);
                  localStorage.setItem("superhive.username", session.username);
                  stripInviteFromHash(session.roomId);
                  setState({ kind: "guest", guest: session });
                } catch (reason) {
                  setState({
                    ...state,
                    error: reason instanceof Error ? reason.message : String(reason),
                  });
                }
              }}
            />
          ) : (
            <NoAccess
              reason={state.reason}
              detail={state.detail}
              ownerPassword={state.ownerPassword === true}
              onPassword={(password) => ownerPasswordLogin(base, password, deviceName())}
              onOwnerSession={(token) => {
                localStorage.removeItem(GUEST_TOKEN_KEY);
                localStorage.setItem(OWNER_TOKEN_KEY, token);
                void evaluate(true);
              }}
              onJoinToken={async (token) => {
                // 接入令牌只用来换设备会话，不存原文
                const result = await ownerTokenLogin(base, token, deviceName());
                localStorage.removeItem(GUEST_TOKEN_KEY);
                if ("token" in result) localStorage.setItem(OWNER_TOKEN_KEY, result.token);
                else localStorage.removeItem(OWNER_TOKEN_KEY);
                await evaluate(true);
              }}
              onRetry={() => void evaluate(true)}
            />
          )}
        </section>
      </main>
    </div>
  );
}

/**
 * 交接码换回来的身份和这台浏览器原来的不是同一个：继续用原来的（默认，焦点在这），还是换过去。
 * 换过去以后原来那个身份进过的房间要重新用邀请链接才能回去
 */
function HandoffChoice({
  current,
  handed,
  onKeep,
  onSwitch,
}: {
  current: string;
  handed: string;
  onKeep: () => void;
  onSwitch: () => void;
}) {
  return (
    <>
      <div className="login-form-heading">
        <h2>{t("换成 {0} 的身份？", { 0: handed })}</h2>
        <p className="login-copy">
          {t(
            "你在这里现在是 {0}。这个链接要把这个页面换成 {1} 的访客身份；换了以后，{0} 进过的房间要重新用邀请链接才能回去。",
            { 0: current, 1: handed },
          )}
        </p>
      </div>
      <div className="access-handoff-actions">
        <Button variant="primary" size="lg" block autoFocus onClick={onKeep}>
          {t("继续用 {0}", { 0: current })}
        </Button>
        <Button variant="secondary" size="lg" block onClick={onSwitch}>
          {t("换成 {0}", { 0: handed })}
        </Button>
      </div>
      <p className="fine-print">
        {t("不是你自己在侧栏里点开的房间，就选「继续用 {0}」。", { 0: current })}
      </p>
    </>
  );
}

function RedeemForm({
  preview,
  error,
  onSubmit,
  previousName,
}: {
  preview: InvitePreview | undefined;
  error: string | undefined;
  onSubmit: (username: string) => Promise<void>;
  /** 已经以这个名字进了这个 Hive 的别的房间 */
  previousName?: string | undefined;
}) {
  const [username, setUsername] = useState(
    previousName ?? localStorage.getItem("superhive.username") ?? "",
  );
  const newIdentity =
    previousName !== undefined &&
    username.trim().toLocaleLowerCase() !== previousName.toLocaleLowerCase();
  const [busy, setBusy] = useState(false);
  const unusable =
    preview?.state === "expired"
      ? t("这个邀请已经过期，请向房主要一个新邀请。")
      : preview?.state === "revoked"
        ? t("这个邀请已被房主撤销。")
        : undefined;
  return (
    <>
      <div className="login-form-heading">
        <h2>
          {preview
            ? t("加入 # {0}", {
                0:
                  typeof preview.roomName === "string" && preview.roomName
                    ? preview.roomName
                    : preview.roomId,
              })
            : t("加入房间")}
        </h2>
        <p className="login-copy">
          {preview && !unusable
            ? t("这是一个限时邀请，{0}。", { 0: formatDeadline(preview.expiresAt) })
            : t("使用邀请链接加入。")}
        </p>
      </div>
      {unusable ? (
        <p className="room-dialog-error" role="alert">
          {unusable}
        </p>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const clean = username.trim();
            if (!clean || busy) return;
            setBusy(true);
            void onSubmit(clean).finally(() => setBusy(false));
          }}
        >
          <label htmlFor="invite-username">{t("你的用户名")}</label>
          <Input
            id="invite-username"
            size="lg"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            maxLength={32}
            placeholder={t("例如 alice…")}
            autoComplete="username"
            spellCheck={false}
          />
          <Button
            type="submit"
            variant="primary"
            block
            className="login-submit"
            disabled={!username.trim()}
            loading={busy}
          >
            <span>{busy ? t("正在加入…") : t("加入")}</span>
          </Button>
          {error && (
            <p className="room-dialog-error" role="alert">
              {error}
            </p>
          )}
          {newIdentity && (
            <p className="fine-print">
              {t(
                "你在这里已经是 {0}。换个名字加入会换成一个新身份，之前进过的房间要再打开它们的邀请链接才能回去。",
                { 0: previousName },
              )}
            </p>
          )}
        </form>
      )}
      {!unusable && <OpenInClient />}
    </>
  );
}

/** 已经在客户端里（本机窗口或别人服务器的窗口）就不用再唤起客户端 */
function insideDesktopClient(): boolean {
  return /\bElectron\//.test(navigator.userAgent);
}

const CLIENT_TRIED_KEY = "superhive.invite.clientTried";

/**
 * 浏览器里打开邀请链接时，先试着唤起本机客户端（superhive://join），由客户端确认后加入；
 * 和 Zoom、飞书会议一样：每个邀请只自动试一次，之后只留一个按钮，没装客户端就照旧在网页里加入。
 * 用隐藏 iframe 唤起（见 launchClient），没装客户端时 Safari 不弹报错、Firefox 不跳错误页；
 * 浏览器第一次会弹它自己的「是否打开」提示，网页跳不过去。
 */
function OpenInClient() {
  const [link] = useState(() => roomJoinLink(window.location.href));
  const [missed, setMissed] = useState(false);
  const open = useCallback(() => {
    setMissed(false);
    launchClient(link, { onMissed: () => setMissed(true) });
  }, [link]);
  useEffect(() => {
    if (insideDesktopClient()) return;
    const tried = sessionStorage.getItem(CLIENT_TRIED_KEY);
    if (tried === window.location.href) return;
    sessionStorage.setItem(CLIENT_TRIED_KEY, window.location.href);
    // 不在卸载时收掉：StrictMode 下开发版会立刻卸载重挂，收掉就等于没唤起；iframe 到时会自己移除
    open();
  }, [open]);
  if (insideDesktopClient()) return null;
  return (
    <div className="invite-open-client">
      <Button variant="secondary" block onClick={open}>
        <span>{t("在客户端中打开")}</span>
      </Button>
      <p className="fine-print" role={missed ? "status" : undefined}>
        {missed
          ? t(
              "没有唤起客户端：可能没装 SuperHive 客户端，或浏览器拦下了。直接在上面用网页加入就行。",
            )
          : t("装了 SuperHive 客户端时，会在客户端里确认后加入；没装就直接在上面用网页加入。")}
      </p>
    </div>
  );
}

/** 明文 HTTP 下输密码：提示一句，不拦着 */
function InsecureNote() {
  if (!insecurePasswordTransport(window.location)) return null;
  return (
    <p className="fine-print access-insecure" role="note">
      {t("当前是明文 HTTP 连接，密码可能被同一网络里的人截获。建议给 Server 配上 HTTPS。")}
    </p>
  );
}

/** 终端打印的一次性链接：设第一个房主密码 */
function SetupPasswordForm({
  valid,
  onSubmit,
  onSkip,
}: {
  valid: boolean;
  onSubmit: (password: string) => Promise<void>;
  onSkip: () => void;
}) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!valid) {
    return (
      <>
        <div className="login-form-heading">
          <h2>{t("设置链接已失效")}</h2>
          <p className="login-copy">
            {t(
              "房主密码已经设过了，或者 Server 重启过。直接输入密码登录；忘了密码就在服务器上运行 npx superhive owner password 重设。",
            )}
          </p>
        </div>
        <Button variant="primary" size="lg" block className="login-submit" onClick={onSkip}>
          <span>{t("去登录")}</span>
        </Button>
      </>
    );
  }
  const short = [...password].length < OWNER_PASSWORD_MIN;
  const mismatch = again.length > 0 && again !== password;
  return (
    <>
      <div className="login-form-heading">
        <h2>{t("设置房主密码")}</h2>
        <p className="login-copy">
          {t("以后从任何地址打开这个 Hive，输入这个密码就能以房主身份进入。这个链接只能用一次。")}
        </p>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (short || again !== password || busy) return;
          setBusy(true);
          setError(undefined);
          void onSubmit(password)
            .catch((reason: unknown) =>
              setError(reason instanceof Error ? reason.message : String(reason)),
            )
            .finally(() => setBusy(false));
        }}
      >
        <Input autoComplete="username" value="owner" readOnly hidden />
        <label htmlFor="owner-setup-password">{t("新密码")}</label>
        <Input
          id="owner-setup-password"
          type="password"
          size="lg"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="new-password"
          placeholder={t("至少 {0} 个字符", { 0: OWNER_PASSWORD_MIN })}
          autoFocus
        />
        <label htmlFor="owner-setup-again">{t("再输入一次")}</label>
        <Input
          id="owner-setup-again"
          type="password"
          size="lg"
          value={again}
          onChange={(event) => setAgain(event.target.value)}
          autoComplete="new-password"
          invalid={mismatch}
        />
        {mismatch && <p className="fine-print access-field-error">{t("两次输入的不一样。")}</p>}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          block
          className="login-submit"
          disabled={short || again !== password}
          loading={busy}
        >
          <span>{t("设好并进入")}</span>
        </Button>
        <InsecureNote />
        {error && (
          <p className="room-dialog-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </>
  );
}

/** 「需要邀请」页上的房主登录：输房主密码 */
function OwnerPasswordForm({
  onPassword,
  onOwnerSession,
}: {
  onPassword: (password: string) => Promise<string>;
  onOwnerSession: (token: string) => void;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form
      className="access-owner-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!password || busy) return;
        setBusy(true);
        setError(undefined);
        void onPassword(password).then(onOwnerSession, (reason: unknown) => {
          setError(reason instanceof Error ? reason.message : String(reason));
          setBusy(false);
        });
      }}
    >
      <Input autoComplete="username" value="owner" readOnly hidden />
      <label htmlFor="owner-password">{t("房主密码")}</label>
      <Input
        id="owner-password"
        type="password"
        size="lg"
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        autoComplete="current-password"
        autoFocus
      />
      <Button
        type="submit"
        variant="primary"
        size="lg"
        block
        className="login-submit"
        disabled={!password}
        loading={busy}
      >
        <span>{t("以房主身份进入")}</span>
      </Button>
      <InsecureNote />
      {error && (
        <p className="room-dialog-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/**
 * 「需要邀请」页上粘贴接入令牌：换一个房主设备会话进入（和密码登录一样能在已登录设备里看到、退出），
 * 不把令牌原文存在浏览器里。没设房主密码时它是「房主登录」里的备用入口
 */
function OwnerTokenForm({
  onJoinToken,
  onBack,
}: {
  onJoinToken: (token: string) => Promise<void>;
  onBack: () => void;
}) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const clean = token.trim();
        if (!clean || busy) return;
        setBusy(true);
        setError(undefined);
        void onJoinToken(clean).catch((reason: unknown) => {
          setError(reason instanceof Error ? reason.message : String(reason));
          setBusy(false);
        });
      }}
    >
      <label htmlFor="owner-token">{t("房主接入令牌")}</label>
      <Input
        id="owner-token"
        size="lg"
        value={token}
        type="password"
        onChange={(event) => setToken(event.target.value)}
        placeholder={t("在 Server 所在电脑的页面或启动日志里找到")}
        autoComplete="off"
        autoFocus
      />
      <Button
        type="submit"
        variant="primary"
        size="lg"
        block
        className="login-submit"
        disabled={!token.trim()}
        loading={busy}
      >
        <span>{t("以房主身份进入")}</span>
      </Button>
      <Button variant="link" className="access-owner-link" onClick={onBack}>
        {t("返回房主登录")}
      </Button>
      {error && (
        <p className="room-dialog-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function NoAccess({
  reason,
  detail,
  ownerPassword,
  onPassword,
  onOwnerSession,
  onJoinToken,
  onRetry,
}: {
  reason: Extract<GateState, { kind: "none" }>["reason"];
  detail: string | undefined;
  ownerPassword: boolean;
  onPassword: (password: string) => Promise<string>;
  onOwnerSession: (token: string) => void;
  onJoinToken: (token: string) => Promise<void>;
  onRetry: () => void;
}) {
  const [showOwner, setShowOwner] = useState<"password" | "token">();
  // 连不上时登不进去，「房主登录」入口先不给
  const reachable = reason !== "unreachable";
  const ownerPanel = reachable && showOwner === "password";
  const localHint = isLocalBrowserHost(window.location.hostname) ? (
    <p className="fine-print access-owner-hint">
      {t(
        "在桌面端「文件 → 在浏览器中打开」或命令行运行 hive open，可直接以房主身份打开；也可以用启动日志里的一次性链接设置房主密码",
      )}
    </p>
  ) : null;
  return (
    <>
      <div className="login-form-heading">
        <h2>
          {reason === "unreachable" ? t("连接失败") : showOwner ? t("房主登录") : t("需要邀请")}
        </h2>
        <p className="login-copy">
          {ownerPanel
            ? ownerPassword
              ? t("输入房主密码，以房主身份进入。不是房主请向房主要邀请链接。")
              : t("还没设房主密码。先在运行 Hive 的那台电脑上设一个，再回到这里输入。")
            : showOwner === "token" && reachable
              ? t("输入房主接入令牌，以房主身份进入。")
              : reasonText[reason]}
        </p>
        {reason === "unreachable" && (
          <p className="fine-print" role="status">
            {t("正在自动重试，服务恢复后会直接进入。")}
          </p>
        )}
        {detail && <p className="fine-print">{detail}</p>}
      </div>
      {!ownerPanel && (
        <Button variant="link" className="access-retry" onClick={onRetry}>
          {t("重新检查")}
        </Button>
      )}
      {ownerPanel ? (
        <>
          {ownerPassword ? (
            <OwnerPasswordForm onPassword={onPassword} onOwnerSession={onOwnerSession} />
          ) : (
            <>
              <p className="access-owner-hint">
                {t("设置 → 设备 → 房主密码 → 设置密码。已经扫码或飞书登录的手机、iPad 上也能设。")}
              </p>
              <Button variant="link" className="access-owner-link" onClick={onRetry}>
                {t("设好了，重新检查")}
              </Button>
            </>
          )}
          {localHint}
          <Button
            variant="link"
            className="access-owner-link"
            onClick={() => setShowOwner("token")}
          >
            {t("改用房主接入令牌")}
          </Button>
          <Button
            variant="link"
            className="access-owner-link"
            onClick={() => setShowOwner(undefined)}
          >
            {t("返回")}
          </Button>
        </>
      ) : showOwner === "token" && reachable ? (
        <>
          <OwnerTokenForm onJoinToken={onJoinToken} onBack={() => setShowOwner("password")} />
          {localHint}
        </>
      ) : reachable ? (
        <Button
          variant="secondary"
          block
          className="access-owner-link"
          onClick={() => setShowOwner("password")}
        >
          {t("房主登录")}
        </Button>
      ) : null}
    </>
  );
}
