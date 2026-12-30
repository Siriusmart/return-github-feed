import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MobileAccess, MobilePairCode } from "@superhive/protocol/mobile";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { copyTextToClipboard } from "./clipboard";
import { confirmAction } from "./confirm-dialog";
import { Disclosure } from "./disclosure";
import { returnFocus } from "./focus-return";
import { t } from "./i18n";
import type { LocalAgentsState } from "./local-agents";
import { Select } from "./select";
import { Tooltip } from "./tooltip";

type Props = { local: Pick<LocalAgentsState, "mobileDevices" | "pairMobile" | "revokeMobile"> };

export function MobileDevicesPanel({ local }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure
      className="mobile-access"
      summary={t("手机配对")}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      {open && <Pairing local={local} />}
    </Disclosure>
  );
}

function Pairing({ local: { mobileDevices, pairMobile, revokeMobile } }: Props) {
  const [data, setData] = useState<MobileAccess>();
  const [grants, setGrants] = useState<MobileAccess["choices"]>([]);
  const [canAct, setCanAct] = useState(false);
  const [pair, setPair] = useState<
    MobilePairCode & { canAct: boolean; cancellation?: "pending" | "failed" }
  >();
  const cancelling = pair?.cancellation === "pending";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"list" | "action">();
  const actionFailed = () => setError((previous) => previous ?? "action");
  const [pastDeadline, setPastDeadline] = useState(false);
  const unconfirmed = pair && pastDeadline && error === "list";
  const [copied, setCopied] = useState(false);
  const mounted = useRef(true);
  const listing = useRef<AbortController | null>(null);
  const current = useRef<string | undefined>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const permission = useRef<HTMLInputElement>(null);
  const generate = useRef<HTMLButtonElement>(null);
  const cancelCode = useRef<HTMLButtonElement>(null);
  const focusAfter = useRef<"rooms" | "form" | "code" | null>(null);
  useLayoutEffect(() => {
    const to = focusAfter.current ?? (unconfirmed ? "code" : null);
    if (!to || busy) return;
    focusAfter.current = null;
    // 原控件消失才补回焦点，异步刷新不能把用户从别处拉回来。
    if (document.activeElement !== document.body) return;
    const rooms = panel.current?.querySelector<HTMLElement>('[role="combobox"]');
    const form = generate.current && !generate.current.disabled ? generate.current : rooms;
    returnFocus(
      (to === "rooms" ? rooms : to === "code" ? cancelCode.current : form) ??
        permission.current ??
        cancelCode.current ??
        panel.current?.closest("details")?.querySelector("summary"),
    );
  }, [busy, data, pair, grants, unconfirmed]);
  const reload = useCallback(
    async (disconnected?: string) => {
      if (!mounted.current) return;
      // 手动刷新或操作完成后要取最新列表，不能再用操作前的结果。
      listing.current?.abort();
      const request = new AbortController();
      listing.current = request;
      const timeout = window.setTimeout(() => {
        request.abort();
        setError("list");
      }, 15_000);
      const finish = () => {
        window.clearTimeout(timeout);
        if (listing.current === request) listing.current = null;
      };
      request.signal.addEventListener("abort", finish, { once: true });
      try {
        const result = await mobileDevices(request.signal);
        if (request.signal.aborted) return;
        setError(undefined);
        setData(result);
        if (disconnected && !result.devices.some((device) => device.id === disconnected))
          focusAfter.current = "form";
        if (current.current && !result.pending.includes(current.current)) {
          current.current = undefined;
          focusAfter.current = "form";
          setPair(undefined);
        }
      } catch {
        if (!request.signal.aborted) setError("list");
      } finally {
        finish();
      }
    },
    [mobileDevices],
  );
  const cancel = async () => {
    if (!pair || cancelling) return;
    setPair({ ...pair, cancellation: "pending" });
    try {
      await revokeMobile(pair.id, true);
      if (!mounted.current || current.current !== pair.id) return;
      current.current = undefined;
      focusAfter.current = "form";
      setPair(undefined);
      // 手机可能已经扫码。仅撤销待配对的码不会移除已连接的设备。
      void reload();
    } catch {
      if (!mounted.current || current.current !== pair.id) return;
      focusAfter.current = "code";
      setPair({ ...pair, cancellation: "failed" });
    }
  };
  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
      listing.current?.abort();
      if (current.current) void revokeMobile(current.current, true).catch(() => {});
    };
  }, [reload, revokeMobile]);
  useEffect(() => {
    const id = pair?.id;
    if (!id || !pair?.expiresAt) return;
    // 慢请求跨过下一轮时跳过该轮，等服务端确认配对码已使用或过期。
    const timer = window.setInterval(() => {
      if (current.current === id && !listing.current) void reload();
    }, 3000);
    // 本地时间只用于断网时隐藏可能失效的码，不能据此撤销或断开设备。
    const deadline = window.setTimeout(
      () => {
        if (current.current === id) setPastDeadline(true);
      },
      Math.max(0, Date.parse(pair.expiresAt) - Date.now()),
    );
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(deadline);
    };
  }, [pair?.id, pair?.expiresAt, reload]);
  const create = async () => {
    setBusy(true);
    setError(undefined);
    setCopied(false);
    try {
      const code = await pairMobile({
        grants: grants.map(({ roomId, memberId }) => ({ roomId, memberId })),
        canAct,
      });
      if (!mounted.current) {
        await revokeMobile(code.id, true);
        return;
      }
      listing.current?.abort();
      current.current = code.id;
      focusAfter.current = "code";
      setPastDeadline(false);
      // 本次配对码的权限已经固定。下一台设备须重新明确授权，取消或过期也一样。
      setPair({ ...code, canAct });
      setCanAct(false);
    } catch {
      focusAfter.current = "form";
      actionFailed();
    } finally {
      setBusy(false);
    }
  };
  const failure = error && (
    <p className="settings-note error" role="alert">
      {unconfirmed ? t("配对码可能已过期，暂时无法确认设备状态。") : t("手机配对操作失败。")}{" "}
      <Button variant="link" size="sm" onClick={() => void reload()}>
        {t("刷新")}
      </Button>
    </p>
  );
  const available =
    data?.choices.filter((choice) => !grants.some((g) => g.roomId === choice.roomId)) ?? [];
  return (
    <div ref={panel} className="mobile-access-body">
      {data && (
        <>
          {pair ? (
            <div className="owner-pair">
              {!unconfirmed && (
                <img src={pair.qrDataUrl} width={176} height={176} alt={t("手机配对码")} />
              )}
              <div>
                {unconfirmed ? failure : <p>{t("用 SuperHive App 扫码，5 分钟内仅限一次。")}</p>}
                <p>{new URL(pair.code).origin}</p>
                <p>
                  {pair.canAct ? t("可派活和回答") : t("只读")} ·{" "}
                  {grants.map((c) => c.name + " (#" + c.roomId + ")").join(", ")}
                </p>
                <Tooltip content={cancelling ? t("正在取消配对…") : undefined}>
                  <div className="owner-pair-actions">
                    {!unconfirmed && (
                      <Button
                        size="sm"
                        disabled={cancelling}
                        onClick={() =>
                          void copyTextToClipboard(pair.code).then(
                            () => setCopied(true),
                            actionFailed,
                          )
                        }
                      >
                        {copied ? t("已复制") : t("复制配对码")}
                      </Button>
                    )}
                    <Button
                      ref={cancelCode}
                      size="sm"
                      variant="ghost"
                      loading={cancelling}
                      onClick={cancel}
                    >
                      {t("取消配对")}
                    </Button>
                  </div>
                </Tooltip>
                {!unconfirmed && pair.cancellation === "failed" && (
                  <p className="settings-note error" role="alert">
                    {t("取消失败，配对码可能仍有效。请重试。")}
                  </p>
                )}
              </div>
            </div>
          ) : !data.origin ? (
            <p className="settings-note">
              {t("请先保存手机可访问的 HTTPS 对外地址，再重新展开手机配对。")}
            </p>
          ) : !data.choices.length ? (
            <p className="settings-note">{t("先在电脑上加入一个房间。")}</p>
          ) : (
            <>
              <p className="settings-note">{data.origin}</p>
              {grants.length > 0 && (
                <ul className="owner-devices">
                  {grants.map((choice) => (
                    <li key={choice.memberId}>
                      <span>
                        <strong>{choice.name}</strong>
                        <small>
                          {choice.username} · #{choice.roomId}
                        </small>
                      </span>
                      <Button
                        size="sm"
                        disabled={busy}
                        variant="ghost"
                        onClick={() => {
                          focusAfter.current = "rooms";
                          setGrants(grants.filter((g) => g !== choice));
                        }}
                      >
                        {t("移除")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {available.length > 0 && grants.length < 12 && (
                <Select
                  aria-label={t("添加房间和署名")}
                  placeholder={t("添加房间和署名")}
                  value=""
                  disabled={busy}
                  options={available.map((c) => ({
                    value: c.memberId,
                    label: c.name + " · " + c.username + " (#" + c.roomId + ")",
                  }))}
                  onChange={(value) => {
                    const choice = available.find((c) => c.memberId === value);
                    if (choice) {
                      focusAfter.current = "rooms";
                      setGrants([...grants, choice]);
                    }
                  }}
                />
              )}
              <label>
                <Checkbox
                  ref={permission}
                  checked={canAct}
                  disabled={busy}
                  onChange={(e) => setCanAct(e.target.checked)}
                />
                {t("允许以房主身份派活、回答和停止任务")}
              </label>
              <p className="settings-note">
                {canAct
                  ? t("仅配对自己的手机。Agent 可能操作这台电脑和其他房间。")
                  : t("只读，可查看所选房间的消息和附件。")}
              </p>
              <div>
                <Tooltip content={grants.length ? undefined : t("先添加房间和署名")}>
                  <Button
                    size="sm"
                    ref={generate}
                    variant="primary"
                    disabled={!grants.length}
                    loading={busy}
                    onClick={create}
                  >
                    {t("生成手机配对码")}
                  </Button>
                </Tooltip>
              </div>
            </>
          )}
          {data.devices.length > 0 && (
            <ul className="owner-devices">
              {data.devices.map((device) => (
                <li key={device.id}>
                  <span>
                    <strong>
                      {device.name} · {device.canAct ? t("可派活和回答") : t("只读")}
                    </strong>
                    <small>{device.rooms.join(", ")}</small>
                    <small>
                      {t("有效期至 {0}", { 0: new Date(device.expiresAt).toLocaleString() })}
                    </small>
                  </span>
                  <Button
                    size="sm"
                    tone="danger"
                    onClick={async () => {
                      if (
                        await confirmAction({
                          title: t("断开这台手机？"),
                          message: t("再次连接需要重新扫码。"),
                          confirmLabel: t("断开"),
                          danger: true,
                        })
                      ) {
                        await revokeMobile(device.id).then(() => reload(device.id), actionFailed);
                      }
                    }}
                  >
                    {t("断开")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {!unconfirmed && failure}
      {!data && !error && <p className="settings-note">{t("加载中…")}</p>}
    </div>
  );
}
