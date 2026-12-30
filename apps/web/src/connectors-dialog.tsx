import { GithubMark, GithubConnector, useGithubConnections } from "./github-connector";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  MAIL_CHANNELS,
  MAIL_PRESETS,
  mailAddressFits,
  type MailChannel,
  type MailMarkResult,
  type MailUnreadResponse,
  type Mailbox,
  type UpdateMailboxRequest,
} from "@superhive/protocol";
import {
  MAIL_LABELS,
  connectMailbox,
  fetchMailUnread,
  fetchMailboxes,
  markMailbox,
  onMailFlagsChanged,
  reconnectMailbox,
  removeMailbox,
  updateMailbox,
} from "./mail-api";
import { serverString } from "./server-text";
import { localized, t } from "./i18n";
import { Select } from "./select";
import { Input } from "./input";
import { Icon } from "./app-icons";
import { trapTab } from "./app-dialog";
import { Button, IconButton } from "./button";
import { confirmAction } from "./confirm-dialog";
import { messageTimeLabel, useTimeOptions, type TimeOptions } from "./message-time";
import { ActivityFacts } from "./activity-facts";
import { returnFocus, useReturnFocusOnClose } from "./focus-return";
import { Pressable } from "./pressable";

function BackGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path
        d="M15 6 9 12l6 6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 邮箱图标：QQ 邮箱蓝、网易红的圆角方块里一个信封，Gmail 是四色的 M；不依赖外部图片 */
export function MailMark({ channel }: { channel: MailChannel }) {
  return (
    <span className={`im-channel-mark mail-mark ${channel}`} aria-hidden="true">
      {channel === "gmail" ? (
        <svg viewBox="0 0 24 24" width="22" height="22">
          <path d="M3 8.2 6.5 10.8V18H4.2A1.2 1.2 0 0 1 3 16.8z" fill="#4285f4" />
          <path d="M17.5 10.8 21 8.2v8.6a1.2 1.2 0 0 1-1.2 1.2h-2.3z" fill="#34a853" />
          <path d="M6.5 10.8 3 8.2V7.4C3 6.2 4.4 5.5 5.4 6.2l1.1.8z" fill="#c5221f" />
          <path d="M6.5 7 12 11.1 17.5 7v3.8L12 14.9l-5.5-4.1z" fill="#ea4335" />
          <path d="M17.5 7 18.6 6.2c1-.7 2.4 0 2.4 1.2v.8l-3.5 2.6z" fill="#fbbc04" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" width="18" height="18">
          <rect
            x="3.5"
            y="6"
            width="17"
            height="12"
            rx="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path
            d="m4.5 7.5 7.5 5.5 7.5-5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </span>
  );
}

const domainHints: Record<MailChannel, string> = localized(() => ({
  qqmail: "qq.com · foxmail.com",
  neteasemail: "163 · 126 · yeah.net",
  gmail: t("含 Google Workspace"),
}));

const authGuides: Record<MailChannel, string> = localized(() => ({
  qqmail: t(
    "在 QQ 邮箱网页版「设置 → 账号与安全 → 安全设置」开启 IMAP/SMTP 服务，生成授权码填在下面。",
  ),
  neteasemail: t(
    "在网易邮箱网页版「设置 → POP3/SMTP/IMAP」开启 IMAP/SMTP 服务，新增一个授权码填在下面。",
  ),
  gmail: t(
    "先给 Google 账号开启两步验证，再到「应用专用密码」页面生成一个 16 位密码填在下面。Gmail 默认已开启 IMAP。",
  ),
}));

/** 授权码在各家叫法不同 */
const passwordLabels: Record<MailChannel, string> = localized(() => ({
  qqmail: t("授权码"),
  neteasemail: t("授权码"),
  gmail: t("应用专用密码"),
}));

/** 卡片上的时间，和消息流一个写法：今天的只写时分，别的天带上哪天（昨天 14:31），跟 12/24 小时制 */
function shortTime(value: string, options: TimeOptions): string {
  return messageTimeLabel(value, { ...options, inSentence: true });
}

type Health = {
  tone: "ok" | "info" | "warning" | "danger";
  label: string;
  problem?: { title: string; fix: string };
};

/** 存着的授权码用不了，要房主重新填：被删 / 改过，或本机密钥换了解不开 */
function needsNewCode(mailbox: Mailbox): boolean {
  const key = mailbox.detailText?.key;
  return key === "error.mail.authFailed" || key === "error.mail.secretUnreadable";
}

export function mailboxHealth(mailbox: Mailbox): Health {
  if (mailbox.status === "connecting") return { tone: "info", label: t("连接中") };
  if (mailbox.status === "error") {
    const title = serverString(mailbox.detailText, mailbox.detail ?? t("原因未知"));
    if (needsNewCode(mailbox)) {
      return {
        tone: "danger",
        label: t("需要更新授权码"),
        problem: {
          title,
          fix:
            mailbox.detailText?.key === "error.mail.secretUnreadable"
              ? t("重新填一次授权码就好，绑定的房间和提醒设置会保留。")
              : t(
                  "授权码可能被删除或改过。点「更新授权码」重新填一次，绑定的房间和提醒设置会保留。",
                ),
        },
      };
    }
    return {
      tone: "warning",
      label: t("连接异常"),
      problem: {
        title,
        fix: t("断线后会自动重连。一直连不上的话，到邮箱设置里看看 IMAP/SMTP 服务是不是还开着。"),
      },
    };
  }
  return { tone: "ok", label: t("正常") };
}

type RoomOption = { id: string; name: string; createdAt: string };
/** roomId：更新授权码时沿用原来绑定的房间 */
type Form = { channel: MailChannel; address: string; password: string; roomId?: string };

/** 连接器目录里的一项：选中后进入它的详情页（已连接的账号 + 连接新账号） */
type CatalogItem = ({ kind: "mail"; id: MailChannel } | { kind: "github"; id: "github" }) & {
  category: string;
  label: string;
  description: string;
};

type Category = { id: string; label: string };

type Detail = {
  item: CatalogItem;
  form?: "connect" | "update";
  /** 在「已连接」页点的「更新授权码」：表单关上后回到那里，不留在详情页 */
  fromConnected?: boolean;
};

/** 连接器分类；以后加 GitLab 这类就加一个分类、往目录里加几项 */
const categories: Category[] = localized(() => [
  { id: "mail", label: t("邮箱") },
  { id: "development", label: t("开发协作") },
]);

const catalog: CatalogItem[] = localized(() => [
  ...MAIL_CHANNELS.map((channel) => ({
    kind: "mail" as const,
    id: channel,
    category: "mail",
    label: MAIL_LABELS[channel],
    description: t("让 Agent 查邮件、读邮件、代发邮件，新邮件提醒你"),
  })),
  {
    kind: "github" as const,
    id: "github" as const,
    category: "development",
    label: "GitHub",
    description: t("查询公开仓库的 Actions 运行，或跟踪到结束"),
  },
]);

function CatalogMark({ item }: { item: CatalogItem }) {
  return item.kind === "github" ? <GithubMark /> : <MailMark channel={item.id} />;
}

/** 左栏：全部、已连接，再按分类 */
type Section = "all" | "connected" | `category:${string}`;

/**
 * 连接器：把外部服务接到房间，让房间里的 Agent 能用。
 * 和设置一样是大面板：左栏按分类，右边是连接器目录（可搜索），点一个进入它的详情页，
 * 在那里看已连接的账号、连接新账号。
 */
/** 要人处理的连接：授权码失效或解不开（断线会自己重连，不算） */
export function connectorIssueCount(mailboxes: readonly Mailbox[] | undefined): number {
  return (mailboxes ?? []).filter((mailbox) => mailbox.status === "error" && needsNewCode(mailbox))
    .length;
}

/**
 * 侧栏「连接器」上的问题计数：房主才查（base、token 都给了），面板开着时不查（面板自己会刷新），
 * 关上后马上再查一次，每分钟兜底刷新；平时没有问题就是 0，入口上什么都不显示
 */
export function useConnectorIssues(
  base: string | undefined,
  token: string | undefined,
  paused: boolean,
): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!base || !token || paused) return;
    let cancelled = false;
    const load = () =>
      fetchMailboxes(base, token).then(
        (result) => {
          if (!cancelled) setCount(connectorIssueCount(result.mailboxes));
        },
        () => undefined,
      );
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [base, token, paused]);
  return base && token ? count : 0;
}

export function ConnectorsDialog({
  base,
  adminToken,
  roomId,
  ownerName,
  rooms = [],
  initialSection = "all",
  onClose,
}: {
  base: string;
  adminToken: string;
  roomId: string;
  ownerName: string;
  rooms?: RoomOption[];
  /** 从带问题计数的入口打开时直接看「已连接」 */
  initialSection?: "all" | "connected";
  onClose: () => void;
}) {
  const github = useGithubConnections(base, adminToken);
  const [mailEnabled, setMailEnabled] = useState(true);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>();
  const [section, setSection] = useState<Section>(initialSection);
  const [query, setQuery] = useState("");
  /** 打开了哪个连接器的详情；form 不为空时在填表单（连新账号 / 给已有账号更新授权码），否则看账号列表 */
  const [detail, setDetail] = useState<Detail>();
  const [form, setForm] = useState<Form>({ channel: "qqmail", address: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const fail = (reason: unknown) =>
    setError(reason instanceof Error ? reason.message : String(reason));
  // 打字和点搜索框的「清除」一样：关掉详情，从「已连接」切回「全部」看结果
  const search = (next: string) => {
    setQuery(next);
    setDetail(undefined);
    if (section === "connected") setSection("all");
  };

  const refresh = useCallback(
    () =>
      fetchMailboxes(base, adminToken).then((result) => {
        setMailEnabled(result.enabled);
        setMailboxes(result.mailboxes);
      }, fail),
    [adminToken, base],
  );

  useEffect(() => {
    void refresh();
    // 连接状态（连接中、断线重连）每 3 秒刷新
    const timer = window.setInterval(() => void refresh(), 3_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  // 打开时焦点进搜索框，关上后回到打开它的按钮（侧栏「连接器」）；Esc 关闭，Tab 只在面板里转
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const activeTab = useRef<HTMLButtonElement>(null);
  const githubTile = useRef<HTMLButtonElement>(null);
  const retryFocus = useReturnFocusOnClose(!!github.issue, () => activeTab.current);
  const backToTile = useReturnFocusOnClose(
    detail?.item.kind === "github",
    () => githubTile.current,
  );
  const savingGithub = github.pending?.method === "POST" || github.pending?.method === "PATCH";
  useLayoutEffect(() => {
    // 保存、回读期间表单控件都被禁用，先把键盘焦点留在弹窗内，避免 Tab 进入背景草稿。
    const dialog = dialogRef.current;
    if (!dialog) return;
    const active = document.activeElement;
    if (savingGithub) {
      if (active === document.body || (dialog.contains(active) && active?.matches(":disabled")))
        dialog.focus({ preventScroll: true });
    } else if (active === dialog) {
      // 提交结束后让原来的回焦逻辑选择保存、重试或入口。用户已移焦时不打断。
      dialog.blur();
    }
  }, [savingGithub]);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    searchRef.current?.focus({ preventScroll: true });
    return () => {
      if (opener?.isConnected) returnFocus(opener);
      // 调整窗口宽度时，侧栏入口可能已折叠、隐藏或卸载。
      for (const selector of [
        '.sidebar-tools [data-entry="connectors"]',
        '.sidebar-tools [data-entry="more"]',
        ".chat-header .mobile-only",
        ".chat-header .rooms-toggle",
      ]) {
        if (document.activeElement !== document.body) break;
        returnFocus(document.querySelector<HTMLElement>(selector));
      }
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const connected = mailboxes ?? [];
  const accountsOf = (item: CatalogItem) =>
    connected.filter((mailbox) => mailbox.channel === item.id);
  const available = (item: CatalogItem) => (item.kind === "github" ? github.enabled : mailEnabled);
  /** 详情页「连接另一个账号」：从表单回来时焦点回到这里 */
  const addRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** 账号列表和表单互换时回到顶上：从靠下的卡片点「更新授权码」，不会停在表单半截 */
  const toTop = () => {
    if (panelRef.current) panelRef.current.scrollTop = 0;
  };

  function startForm(next: Detail & { form: "connect" | "update" }, mailbox?: Mailbox) {
    if (next.item.kind !== "mail") return;
    toTop();
    setError(undefined);
    setForm({
      channel: next.item.id,
      address: mailbox?.address ?? "",
      password: "",
      // 更新授权码沿用原来的房间
      ...(mailbox ? { roomId: mailbox.roomId } : {}),
    });
    setDetail(next);
  }

  /** 目录里点一个连接器：还没连过账号的直接给表单，连过的先看账号列表 */
  function openDetail(item: CatalogItem) {
    if (item.kind === "mail" && accountsOf(item).length === 0) startForm({ item, form: "connect" });
    else {
      if (item.kind === "github") {
        // 入口即将卸载。切回正在断开的仓库时，也要把键盘焦点留在弹窗里。
        backToTile(item.id);
        returnFocus(activeTab.current);
      }
      setError(undefined);
      setDetail({ item });
    }
  }

  function openUpdate(mailbox: Mailbox) {
    const item = catalog.find((entry) => entry.id === mailbox.channel);
    if (item) startForm({ item, form: "update", fromConnected: !detail }, mailbox);
  }

  /** 取消或提交成功后关上表单：回到账号列表（从「已连接」页来的回那里） */
  function closeForm() {
    toTop();
    setForm((current) => ({ ...current, password: "" }));
    if (detail?.fromConnected) {
      setDetail(undefined);
      return;
    }
    setDetail((current) => current && { item: current.item });
    window.requestAnimationFrame(() => {
      addRef.current?.focus({ preventScroll: true });
    });
  }

  async function submit() {
    setError(undefined);
    setBusy(true);
    try {
      await connectMailbox(base, adminToken, form.roomId ?? roomId, {
        channel: form.channel,
        ownerName,
        address: form.address.trim(),
        password: form.password,
      });
      // 先拿到新账号再关表单：第一次连上时不会先闪一下「还没有连接账号」
      await refresh();
      closeForm();
    } catch (reason) {
      fail(reason);
    } finally {
      // 授权码交给服务端就清掉，不留在页面里
      setForm((current) => ({ ...current, password: "" }));
      setBusy(false);
    }
  }

  const update = (action: Promise<unknown>) => void action.then(refresh, fail);
  const targetRoom = form.roomId ?? roomId;
  const roomName = rooms.find((room) => room.id === targetRoom)?.name ?? targetRoom;
  const accounts = detail ? accountsOf(detail.item) : [];
  /** 还没连过账号时才介绍这个连接器能做什么；连过的标题只留一行 */
  const intro = accounts.length === 0;

  const card = (mailbox: Mailbox) => (
    <MailboxCard
      key={mailbox.id}
      base={base}
      adminToken={adminToken}
      mailbox={mailbox}
      rooms={rooms}
      onUpdate={(patch) => update(updateMailbox(base, adminToken, mailbox.id, patch))}
      onReconnect={() => update(reconnectMailbox(base, adminToken, mailbox.id))}
      onUpdateCode={() => openUpdate(mailbox)}
      onRemove={async () => {
        const confirmed = await confirmAction({
          title: t("断开 {0}？", { 0: mailbox.address }),
          message: t("断开后 Agent 不能再读写这个邮箱，保存的授权码也会删除。"),
          confirmLabel: t("断开"),
          danger: true,
        });
        if (confirmed) update(removeMailbox(base, adminToken, mailbox.id));
      }}
    />
  );

  const needle = query.trim().toLocaleLowerCase();
  const matches = (item: CatalogItem) =>
    !needle ||
    [item.label, item.description, categories.find((c) => c.id === item.category)?.label ?? ""]
      .join(" ")
      .toLocaleLowerCase()
      .includes(needle);
  const shownCategories = categories.filter(
    (category) => section === "all" || section === `category:${category.id}`,
  );

  const showSection = (id: Section) => {
    setSection(id);
    setDetail(undefined);
    setError(undefined);
  };

  const tabs: Array<{ id: Section; label: string; count?: number }> = [
    { id: "all", label: t("全部连接器"), count: catalog.length },
    { id: "connected", label: t("已连接"), count: connected.length + github.connections.length },
    ...categories.map((category) => ({
      id: `category:${category.id}` as Section,
      label: category.label,
      count: catalog.filter((item) => item.category === category.id).length,
    })),
  ];

  return (
    <div className="settings-dialog-layer">
      <Pressable className="settings-dialog-scrim" aria-label={t("关闭")} onClick={onClose} />
      <div
        ref={dialogRef}
        className="settings-dialog connectors-dialog"
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="connectors-dialog-title"
        onKeyDown={(event) => {
          if (event.key === "Tab") trapTab(event, dialogRef.current);
        }}
      >
        <header className="settings-dialog-header connectors-header">
          <div>
            <h2 id="connectors-dialog-title">{t("连接器")}</h2>
            <p>{t("把外部服务接到房间，让房间里的 Agent 能用。")}</p>
          </div>
          <Input
            ref={searchRef}
            type="search"
            className="connectors-search"
            placeholder={t("搜索连接器")}
            aria-label={t("搜索连接器")}
            value={query}
            onChange={(event) => search(event.target.value)}
            onClear={() => search("")}
          />
          <IconButton className="dialog-close" label={t("关闭")} onClick={onClose}>
            <Icon name="close" />
          </IconButton>
        </header>
        <div className="settings-dialog-layout">
          <nav
            className="settings-tabs connectors-tabs"
            aria-label={t("连接器分类")}
            role="tablist"
          >
            {tabs.map((tab, index) => (
              <Pressable
                role="tab"
                key={tab.id}
                ref={section === tab.id ? activeTab : undefined}
                aria-selected={section === tab.id}
                aria-controls="connectors-panel"
                tabIndex={section === tab.id ? 0 : -1}
                className={section === tab.id ? "active" : ""}
                onClick={() => showSection(tab.id)}
                onKeyDown={(event) => {
                  // 和设置面板一样：上下（左右）键在分类间切换，焦点跟着走
                  if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) {
                    return;
                  }
                  event.preventDefault();
                  const direction =
                    event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
                  const nextIndex = (index + direction + tabs.length) % tabs.length;
                  showSection(tabs[nextIndex]!.id);
                  window.requestAnimationFrame(() => {
                    const tabButtons =
                      dialogRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                    tabButtons?.[nextIndex]?.focus();
                  });
                }}
              >
                <strong>{tab.label}</strong>
                {tab.count !== undefined && <span className="connectors-count">{tab.count}</span>}
              </Pressable>
            ))}
          </nav>

          <ConnectorsPanel
            ref={panelRef}
            label={tabs.find((tab) => tab.id === section)?.label}
            issue={github.issue}
            issueAction={github.issueAction}
            resolveIssue={() => {
              retryFocus("github");
              github.resolveIssue();
            }}
          >
            {error && (
              <p className="room-dialog-error" role="alert">
                {error}
              </p>
            )}
            {mailboxes === undefined ? (
              <p className="im-loading">{t("正在加载…")}</p>
            ) : detail ? (
              <section className="connector-detail" aria-labelledby="connector-detail-title">
                <Button
                  variant="ghost"
                  size="sm"
                  className="connector-back"
                  disabled={busy}
                  onClick={() => {
                    setDetail(undefined);
                    setError(undefined);
                  }}
                >
                  <BackGlyph />
                  {t("返回连接器")}
                </Button>
                <div className={intro ? "connector-detail-head" : "connector-detail-head compact"}>
                  <CatalogMark item={detail.item} />
                  <div>
                    <h3 id="connector-detail-title">{detail.item.label}</h3>
                    {detail.item.kind === "github" ? (
                      <p>
                        {t(
                          "只读访问公开仓库，无需令牌。选定房间后，向 Agent 发送 Actions 运行链接即可查询。只有明确要求通知时才会跟踪。",
                        )}
                      </p>
                    ) : (
                      <small>{domainHints[detail.item.id]}</small>
                    )}
                    {intro && detail.item.kind === "mail" && (
                      <p>
                        {t(
                          "让 Agent 帮你查邮件、读邮件、代发邮件（发之前要你批准）；收到新邮件时在指定的房间里提醒你，并推到飞书、微信。",
                        )}
                      </p>
                    )}
                  </div>
                </div>
                {detail.item.kind === "github" ? (
                  <GithubConnector github={github} rooms={rooms} />
                ) : detail.form ? (
                  <div>
                    {/* 第一次连接时整页就是这张表单，不用再起标题 */}
                    {!intro && (
                      <h4 className="connectors-heading">
                        {detail.form === "update" ? t("更新授权码") : t("连接另一个账号")}
                      </h4>
                    )}
                    <AddMailbox
                      form={form}
                      update={detail.form === "update"}
                      busy={busy}
                      roomName={roomName}
                      onForm={setForm}
                      onSubmit={() => void submit()}
                      {...(!intro || detail.form === "update" ? { onCancel: closeForm } : {})}
                    />
                  </div>
                ) : (
                  <div className="connector-accounts">
                    <div className="connector-accounts-head">
                      <h4 className="connectors-heading">{t("已连接的账号")}</h4>
                      {available(detail.item) && (
                        <Button
                          ref={addRef}
                          size="sm"
                          onClick={() => startForm({ item: detail.item, form: "connect" })}
                        >
                          {accounts.length ? t("连接另一个账号") : t("连接账号")}
                        </Button>
                      )}
                    </div>
                    {accounts.length ? (
                      <ul className="im-cards" aria-label={t("已连接的账号")}>
                        {accounts.map(card)}
                      </ul>
                    ) : (
                      <p className="connectors-empty">{t("还没有连接账号。")}</p>
                    )}
                  </div>
                )}
              </section>
            ) : section === "connected" ? (
              <section aria-labelledby="connectors-connected-title">
                <h3 id="connectors-connected-title" className="connectors-title">
                  {t("已连接")}
                </h3>
                <GithubConnector github={github} rooms={rooms} connectedTab={activeTab} />
                {connected.length ? (
                  <ul className="im-cards" aria-label={t("已连接的连接器")}>
                    {connected.map(card)}
                  </ul>
                ) : github.connections.length ? null : (
                  <p className="connectors-empty">{t("还没有连接任何服务。")}</p>
                )}
              </section>
            ) : (
              <>
                {shownCategories.map((category) => {
                  const items = catalog.filter(
                    (item) => item.category === category.id && matches(item),
                  );
                  if (!items.length) return null;
                  return (
                    <section key={category.id} className="connectors-section">
                      <h3 className="connectors-title">{category.label}</h3>
                      <ul className="connectors-grid" aria-label={category.label}>
                        {items.map((item) => {
                          const count =
                            item.kind === "github"
                              ? github.connections.length
                              : accountsOf(item).length;
                          return (
                            <li key={item.id}>
                              <Pressable
                                ref={item.kind === "github" ? githubTile : undefined}
                                className="connector-tile"
                                disabled={!available(item)}
                                onClick={() => openDetail(item)}
                              >
                                <CatalogMark item={item} />
                                <span>
                                  <strong>
                                    {item.label}
                                    {count > 0 && (
                                      <em className="connector-badge">
                                        {t("已连接 {0}", { 0: count })}
                                      </em>
                                    )}
                                  </strong>
                                  <small>
                                    {available(item)
                                      ? item.description
                                      : item.kind === "github"
                                        ? t("沙箱中不可用")
                                        : t("已被关闭（HIVE_MAIL=0）")}
                                  </small>
                                </span>
                              </Pressable>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  );
                })}
                {shownCategories.every(
                  (category) =>
                    !catalog.some((item) => item.category === category.id && matches(item)),
                ) && (
                  <p className="connectors-empty">{t("没有找到「{0}」", { 0: query.trim() })}</p>
                )}
              </>
            )}
          </ConnectorsPanel>
        </div>
      </div>
    </div>
  );
}

/** 将重试入口留在滚动区上方，不遮住卡片，也不用把用户从列表末尾带回顶部。 */
function ConnectorsPanel({
  ref,
  label,
  issue,
  issueAction,
  resolveIssue,
  children,
}: {
  ref: Ref<HTMLDivElement>;
  label?: string;
  issue: ReturnType<typeof useGithubConnections>["issue"];
  issueAction: Ref<HTMLButtonElement>;
  resolveIssue: () => void;
  children: ReactNode;
}) {
  return (
    <div id="connectors-panel" className="connectors-panel" role="tabpanel" aria-label={label}>
      {issue && (
        <div role="alert" className="room-dialog-error github-load-error">
          <span>{issue.message}</span>
          <Button ref={issueAction} onClick={resolveIssue}>
            {issue.kind === "changed" ? t("关闭提示") : t("重试")}
          </Button>
        </div>
      )}
      <div ref={ref} className="settings-dialog-content connectors-content">
        {children}
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="im-fact">
      <span className="im-fact-label" aria-hidden="true">
        {label}
      </span>
      {children}
    </div>
  );
}

function MailboxCard({
  base,
  adminToken,
  mailbox,
  rooms,
  onUpdate,
  onReconnect,
  onUpdateCode,
  onRemove,
}: {
  base: string;
  adminToken: string;
  mailbox: Mailbox;
  rooms: RoomOption[];
  onUpdate: (patch: UpdateMailboxRequest) => void;
  onReconnect: () => void;
  onUpdateCode: () => void;
  onRemove: () => void;
}) {
  const health = mailboxHealth(mailbox);
  const timeOptions = useTimeOptions();
  const roomName = mailbox.roomName ?? mailbox.roomId;
  const roomOptions = rooms.some((room) => room.id === mailbox.roomId)
    ? rooms
    : [{ id: mailbox.roomId, name: roomName }, ...rooms];
  const usable = mailbox.rooms.map((room) => room.id);
  const addable = rooms.filter((room) => !usable.includes(room.id));
  const authProblem = needsNewCode(mailbox);
  return (
    <li className={`im-card mail-card ${health.tone}`}>
      <div className="im-card-head">
        <MailMark channel={mailbox.channel} />
        <div className="im-card-title">
          <strong>{mailbox.address}</strong>
          <small>{MAIL_LABELS[mailbox.channel]}</small>
        </div>
        <span className={`im-health ${health.tone}`}>
          <span className="im-health-dot" aria-hidden="true" />
          {health.label}
        </span>
        <div className="im-card-actions">
          {/* 要你处理的那一步用主要按钮；断开放最后、红字（和 IM 卡片一样） */}
          {authProblem ? (
            <Button variant="primary" size="sm" onClick={onUpdateCode}>
              {t("更新授权码")}
            </Button>
          ) : (
            mailbox.status === "error" && (
              <Button variant="primary" size="sm" onClick={onReconnect}>
                {t("重新连接")}
              </Button>
            )
          )}
          <Button size="sm" tone="danger" onClick={onRemove}>
            {t("断开")}
          </Button>
        </div>
      </div>

      <div className="im-card-facts mail-card-facts">
        <Fact label={t("可用房间")}>
          <div className="mail-rooms" role="group" aria-label={t("可用房间")}>
            {mailbox.allRooms ? (
              <span className="mail-room-chip">
                {t("所有房间")}
                <Pressable
                  className="mail-room-remove"
                  aria-label={t("改回只在指定房间可用")}
                  onClick={() => onUpdate({ allRooms: false })}
                >
                  ×
                </Pressable>
              </span>
            ) : (
              mailbox.rooms.map((room) => (
                <span key={room.id} className="mail-room-chip">
                  <span className="mail-room-name"># {room.name}</span>
                  {room.id !== mailbox.roomId && (
                    <Pressable
                      className="mail-room-remove"
                      aria-label={t("不再在 #{0} 里用", { 0: room.name })}
                      onClick={() => onUpdate({ rooms: usable.filter((item) => item !== room.id) })}
                    >
                      ×
                    </Pressable>
                  )}
                </span>
              ))
            )}
            {!mailbox.allRooms && (
              <Select
                className="im-fact-select mail-room-add"
                aria-label={t("添加可用房间")}
                value=""
                placeholder={t("+ 添加")}
                menuMinWidth={220}
                options={[
                  {
                    value: "*",
                    label: t("所有房间"),
                    description: t("你所有房间里的 Agent 都能用这个邮箱"),
                  },
                  ...addable.map((room) => ({ value: room.id, label: `# ${room.name}` })),
                ]}
                onChange={(next) =>
                  onUpdate(next === "*" ? { allRooms: true } : { rooms: [...usable, next] })
                }
              />
            )}
          </div>
        </Fact>
        <Fact label={t("新邮件提醒")}>
          <Select
            className="im-fact-select"
            aria-label={t("新邮件提醒")}
            value={mailbox.notify === "off" ? "off" : mailbox.roomId}
            options={[
              ...roomOptions.map((room) => ({
                value: room.id,
                label: t("发到 #{0}", { 0: room.name }),
                description: t("每封新邮件在这个房间里提醒，并推到飞书、微信；不会唤醒 Agent"),
              })),
              {
                value: "off",
                label: t("不提醒"),
                description: t("只在你让 Agent 查邮件时才看"),
              },
            ]}
            onChange={(next) => {
              if (next === "off") onUpdate({ notify: "off" });
              else onUpdate({ roomId: next, notify: "all" });
            }}
          />
        </Fact>
      </div>

      {mailbox.status === "connected" && (
        <MailUnread base={base} adminToken={adminToken} mailbox={mailbox} />
      )}

      <ActivityFacts
        className="im-card-activity"
        options={timeOptions}
        facts={[
          {
            text: t("{0} 连接", { 0: shortTime(mailbox.createdAt, timeOptions) }),
            at: mailbox.createdAt,
          },
          mailbox.lastMailAt
            ? {
                text: t("最近收到新邮件 {0}", { 0: shortTime(mailbox.lastMailAt, timeOptions) }),
                at: mailbox.lastMailAt,
              }
            : { text: t("连接后还没收到新邮件") },
        ]}
      />

      {health.problem && (
        <div className={`im-problem ${health.tone}`} role="status">
          <strong>{health.problem.title}</strong>
          <p>{health.problem.fix}</p>
        </div>
      )}
    </li>
  );
}

/** 「全部标为已读」时只标到数未读时最大的那封：那之后到的新邮件不算 */
type UnreadState =
  | { kind: "loading" }
  | { kind: "ready"; count: MailUnreadResponse }
  | { kind: "error"; message: string };

/**
 * 邮箱卡片里的「收件箱未读」一行：几封未读、「全部标为已读」，最近一次改的已读能撤销（服务端记着最近 5 次，
 *   撤一次露出更早的那次；撤销带上显示的那次的时间，这期间 Agent 又改了的话服务端不撤，叫人重新看）。
 * - 未读数打开面板时数一次（服务端只读打开收件箱），改完、别处改了（mail.flags.changed）再数；不跟着 3 秒刷新，
 *   免得一直连邮箱服务器。
 * - 点了先确认，写明哪个邮箱、几封；只标到数的时候那封，确认之后才到的新邮件不会被一起标掉。
 * - 中途断了写明标好了几封（停在哪封对人没用，不写），「接着标」只改剩下的；接着标完的和前面的算同一次，撤销一起撤。
 * - 撤销断在半路写「没撤完」，给「接着撤销」；绝不给「接着标」（那会把刚改回未读的又标掉）。
 */
function MailUnread({
  base,
  adminToken,
  mailbox,
}: {
  base: string;
  adminToken: string;
  mailbox: Mailbox;
}) {
  const timeOptions = useTimeOptions();
  const [state, setState] = useState<UnreadState>({ kind: "loading" });
  const [busy, setBusy] = useState<"mark" | "undo">();
  /**
   * 上一次没做完：「全部标为已读」断了给「接着标」（只照原来数的那些标，之后到的新邮件不算，所以必须带着 count）；
   * 撤销断了给「接着撤销」
   */
  const [partial, setPartial] = useState<
    | { kind: "mark"; result: MailMarkResult; count: MailUnreadResponse }
    | { kind: "undo"; result: MailMarkResult }
  >();
  const [error, setError] = useState<string>();
  /** 这一页正在标 / 撤销：服务端推来的 mail.flags.changed 先不数，做完统一数一次（不然点一下要数两三次） */
  const working = useRef(false);

  const load = useCallback(
    () =>
      fetchMailUnread(base, adminToken, mailbox.id).then(
        (count) => setState({ kind: "ready", count }),
        (reason: unknown) =>
          setState({
            kind: "error",
            message: reason instanceof Error ? reason.message : String(reason),
          }),
      ),
    [adminToken, base, mailbox.id],
  );
  useEffect(() => {
    void load();
    return onMailFlagsChanged((address) => {
      if (working.current) return;
      if (address.toLowerCase() === mailbox.address.toLowerCase()) void load();
    });
  }, [load, mailbox.address]);

  const finish = async (work: () => Promise<MailMarkResult>, kind: "mark" | "undo") => {
    setBusy(kind);
    setError(undefined);
    working.current = true;
    try {
      return await work();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return undefined;
    } finally {
      // 出错了也重新数：收件箱重建过时拿到新的 UIDVALIDITY，不然按钮一直带着旧的、怎么点都失败
      await load();
      working.current = false;
      setBusy(undefined);
    }
  };

  const markAllAgain = (count: MailUnreadResponse) =>
    finish(async () => {
      const result = await markMailbox(base, adminToken, mailbox.id, {
        all: true,
        upTo: count.upTo,
        validity: count.validity,
      });
      // 邮件卡片不用这里通知：服务端改完给房主的网页推 mail.flags.changed，这一页也收得到
      setPartial(result.error ? { kind: "mark", result, count } : undefined);
      return result;
    }, "mark");

  // 带上卡片上显示的那一次：这期间 Agent 又改了几封（栈顶换了），服务端不撤，叫人重新看一眼
  const undo = (at: string | undefined) =>
    finish(async () => {
      const result = await markMailbox(base, adminToken, mailbox.id, {
        undo: true,
        ...(at ? { at } : {}),
      });
      setPartial(result.error ? { kind: "undo", result } : undefined);
      return result;
    }, "undo");

  const markAll = async (count: MailUnreadResponse) => {
    const confirmed = await confirmAction({
      title: t("把 {0} 的 {1} 封未读全部标为已读？", {
        0: mailbox.address,
        1: count.unread.toLocaleString(),
      }),
      message: t(
        "只改收件箱：归档和其他文件夹里的不动，点了以后才到的新邮件也不算。邮箱服务器上会真的改成已读，手机和电脑上的邮件客户端也会跟着变；做完可以撤销。",
      ),
      confirmLabel: t("全部标为已读"),
    });
    if (confirmed) await markAllAgain(count);
  };

  const count = state.kind === "ready" ? state.count : undefined;
  // 服务端记着最近几次改的已读，这里只显示最上面那次；撤销也只撤它（带上它的 at，换了服务端就不撤）
  const last = count?.lastMark;
  // 收件箱被邮箱服务器重建过（重新数出来的 UIDVALIDITY 变了）：没做完的那次已经接不上了（服务端也不再记得），
  // 不再给「接着标 / 接着撤销」，按新数的给「全部标为已读」。
  // 没撤完的那次已经不在最上面了（别处撤完了、Agent 又改了几封）：也不再给「接着撤销」，显示服务端现在最上面那次
  const pending =
    !partial ||
    (count && count.validity !== partial.result.validity) ||
    (partial.kind === "undo" && count && !busy && !last?.undoStopped)
      ? undefined
      : partial;
  const lastParams = last && {
    0: shortTime(last.at, timeOptions),
    1: last.agent ?? "",
    2: last.done.toLocaleString(),
  };
  return (
    <div className="mail-unread" aria-busy={busy ? true : undefined}>
      <div className="mail-unread-row">
        <span className="mail-unread-count" role="status">
          {busy === "mark" && count
            ? t("正在把 {0} 封标为已读…", { 0: count.unread.toLocaleString() })
            : state.kind === "loading"
              ? t("正在数收件箱的未读…")
              : state.kind === "error"
                ? t("数不出收件箱的未读：{0}", { 0: state.message })
                : count!.unread > 0
                  ? t("收件箱有 {0} 封未读", { 0: count!.unread.toLocaleString() })
                  : t("收件箱没有未读")}
        </span>
        {state.kind === "error" ? (
          <Button size="sm" onClick={() => void load()}>
            {t("重新数")}
          </Button>
        ) : (
          // 没标完时只给「接着标」：照原来数的那些接着改，不另起一次（那样会把之后到的新邮件也算进去）
          count &&
          count.unread > 0 &&
          !pending && (
            <Button
              size="sm"
              loading={busy === "mark"}
              disabled={Boolean(busy)}
              onClick={() => void markAll(count)}
            >
              {t("全部标为已读")}
            </Button>
          )
        )}
      </div>
      {last && !pending && (
        <div className="mail-unread-row mail-unread-last">
          <span>
            {last.undoStopped
              ? last.seen
                ? t("撤销没做完：还有 {0} 封没改回未读", { 0: last.done.toLocaleString() })
                : t("撤销没做完：还有 {0} 封没改回已读", { 0: last.done.toLocaleString() })
              : last.seen
                ? last.agent
                  ? t("{0} {1} 把 {2} 封标为已读", lastParams)
                  : t("{0} 把 {2} 封标为已读", lastParams)
                : last.agent
                  ? t("{0} {1} 把 {2} 封改回未读", lastParams)
                  : t("{0} 把 {2} 封改回未读", lastParams)}
          </span>
          <Button
            size="sm"
            variant="ghost"
            loading={busy === "undo"}
            disabled={Boolean(busy)}
            onClick={() => void undo(last.at)}
          >
            {last.undoStopped ? t("接着撤销") : t("撤销这次")}
          </Button>
        </div>
      )}
      {pending?.kind === "mark" && (
        <div className="im-problem warning" role="status">
          <strong>
            {t("没标完：{0} 封里标好了 {1} 封", {
              0: pending.result.total.toLocaleString(),
              1: pending.result.done.toLocaleString(),
            })}
          </strong>
          <p>
            {serverString(pending.result.error, t("邮箱服务器没改成。"))}
            <br />
            {t("点「接着标」只改剩下的，标好的不会重复改。")}
          </p>
          <div>
            <Button
              size="sm"
              variant="primary"
              loading={busy === "mark"}
              disabled={Boolean(busy)}
              onClick={() => void markAllAgain(pending.count)}
            >
              {t("接着标")}
            </Button>
          </div>
        </div>
      )}
      {pending?.kind === "undo" && (
        <div className="im-problem warning" role="status">
          <strong>
            {t("没撤完：{0} 封里改回了 {1} 封", {
              0: pending.result.total.toLocaleString(),
              1: pending.result.done.toLocaleString(),
            })}
          </strong>
          <p>
            {serverString(pending.result.error, t("邮箱服务器没改成。"))}
            <br />
            {t("点「接着撤销」只改回剩下的，改回了的不会重复改。")}
          </p>
          <div>
            <Button
              size="sm"
              variant="primary"
              loading={busy === "undo"}
              disabled={Boolean(busy)}
              onClick={() => void undo(last?.at)}
            >
              {t("接着撤销")}
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p className="mail-unread-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function AddMailbox({
  form,
  update = false,
  busy,
  roomName,
  onForm,
  onSubmit,
  onCancel,
}: {
  form: Form;
  /** 给已有账号更新授权码：地址不能改，绑定的房间和提醒设置都保留 */
  update?: boolean;
  busy: boolean;
  roomName: string;
  onForm: (form: Form) => void;
  onSubmit: () => void;
  /** 从账号列表进来的才有「取消」；第一次连接时整页就是这张表单，用左上角返回 */
  onCancel?: () => void;
}) {
  const preset = MAIL_PRESETS[form.channel];
  const address = form.address.trim();
  const wrongProvider =
    address.includes("@") && /\.[^.@]+$/.test(address) && !mailAddressFits(form.channel, address);
  const ready =
    mailAddressFits(form.channel, address) && form.password.replace(/\s+/g, "").length >= 4;
  return (
    <form
      className="im-add-flow"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) onSubmit();
      }}
    >
      <p className="im-guide">
        {authGuides[form.channel]}{" "}
        <a href={preset.authCodeUrl} target="_blank" rel="noreferrer">
          {t("怎么生成{0}", { 0: passwordLabels[form.channel] })}
        </a>
      </p>

      <div className="mail-form">
        <div className="mail-field">
          <label>
            <span>{t("邮箱地址")}</span>
            <Input
              type="email"
              autoComplete="off"
              spellCheck={false}
              value={form.address}
              disabled={busy}
              readOnly={update}
              autoFocus={!update}
              placeholder={`name@${preset.domains[0]}`}
              invalid={wrongProvider}
              onChange={(event) => onForm({ ...form, address: event.target.value })}
            />
          </label>
          {wrongProvider && (
            <small className="im-failed">
              {t("这里只能填 {0} 的地址", { 0: preset.domains.join("、") })}
            </small>
          )}
        </div>
        <div className="mail-field">
          <label>
            <span>{passwordLabels[form.channel]}</span>
            <Input
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={form.password}
              disabled={busy}
              autoFocus={update}
              placeholder={t("不是邮箱的登录密码")}
              onChange={(event) => onForm({ ...form, password: event.target.value })}
            />
          </label>
        </div>
      </div>

      {!update && (
        <div className="im-risk mail-note" role="note">
          <strong>{t("连上之后")}</strong>
          <ul>
            <li>
              {t(
                "先在 #{0} 里可用：这个房间的 Agent 能搜、读这个邮箱的邮件，不会把邮件标成已读；连上后可以再加别的房间，或开给所有房间。",
                {
                  0: roomName,
                },
              )}
            </li>
            <li>{t("Agent 代发邮件时，房间里会先出现一条「允许 / 拒绝」，你批了才发出。")}</li>
            <li>
              {t(
                "收到新邮件时在这个房间里提醒你，并推到飞书、微信，不会自动叫 Agent 处理；提醒发到哪个房间、要不要提醒都能改。",
              )}
            </li>
            <li>{t("授权码加密保存在 SuperHive 服务端；在邮箱设置里删掉它，连接就立刻失效。")}</li>
          </ul>
        </div>
      )}

      <div className="dialog-actions">
        {onCancel && (
          <Button disabled={busy} onClick={onCancel}>
            {t("取消")}
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={!ready || busy}>
          {busy
            ? t("正在登录邮箱，验证收信和发信…")
            : update
              ? t("更新授权码")
              : t("连接 {0}", { 0: MAIL_LABELS[form.channel] })}
        </Button>
      </div>
    </form>
  );
}
