/**
 * 设置 · 这台电脑 · 自动更新：桌面客户端的三档自动更新模式（参考 VS Code `update.mode`）。
 *
 * - auto（默认）：自动检查，检测到可原地更新的新版时在后台静默下载并校验，下好后提示「重启以更新」，
 *   不重启也会在 Mac 下次退出 / Windows 下次打开时生效；
 * - prompt：自动检查并提示有新版本，由用户手动点击「下载并更新」；
 * - off：关闭自动检查和后台下载，保留状态栏与菜单里的手动「检查更新」。
 *
 * 只在桌面端、页面是本机 Hive、且桌面端暴露了 getSettings / setMode / onSettingsChange 时显示。
 */
import { useCallback, useEffect, useState } from "react";
import { Icon } from "./app-icons";
import { Button } from "./button";
import {
  desktopBridge,
  ipcMessage,
  type DesktopUpdateMode,
  type DesktopUpdateSettings,
  type DesktopUpdatesApi,
} from "./desktop-bridge";
import { checkDesktopUpdatesNow, installReasonText } from "./desktop-update";
import { t } from "./i18n";
import { Pressable } from "./pressable";

function hasSettingsApi(
  api: DesktopUpdatesApi | undefined,
): api is DesktopUpdatesApi &
  Required<Pick<DesktopUpdatesApi, "getSettings" | "setMode" | "onSettingsChange">> {
  return Boolean(api?.getSettings && api?.setMode && api?.onSettingsChange);
}

/** 订阅并修改桌面端自动更新模式；不在桌面端或老版本桌面端时 state 为 undefined */
export function useDesktopUpdateSettings(
  api: DesktopUpdatesApi | undefined = desktopBridge()?.updates,
) {
  const ready = hasSettingsApi(api) ? api : undefined;
  const [state, setState] = useState<DesktopUpdateSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!ready) {
      setState(undefined);
      return;
    }
    let alive = true;
    ready.getSettings().then(
      (value) => alive && setState(value),
      () => undefined,
    );
    const off = ready.onSettingsChange((value) => {
      if (alive) setState(value);
    });
    return () => {
      alive = false;
      off();
    };
  }, [ready]);

  const setMode = useCallback(
    async (mode: DesktopUpdateMode) => {
      if (!ready || busy || state?.mode === mode) return;
      setError(undefined);
      setBusy(true);
      try {
        setState(await ready.setMode(mode));
      } catch (reason) {
        setError(ipcMessage(reason));
        await ready.getSettings().then(setState, () => undefined);
      } finally {
        setBusy(false);
      }
    },
    [ready, busy, state?.mode],
  );

  return { state, busy, error, setMode };
}

/** 设置页三档说明；状态栏版本弹层用更紧凑的文案 */
export function desktopUpdateModeOptions(
  platform: string,
  compact = false,
): ReadonlyArray<{ value: DesktopUpdateMode; label: string; hint: string }> {
  const isWin = platform === "win32";
  if (compact) {
    return [
      {
        value: "auto",
        label: t("自动下载更新（推荐）"),
        hint: isWin ? t("后台下好，重启或下次打开时生效") : t("后台下好，重启或下次退出时生效"),
      },
      {
        value: "prompt",
        label: t("仅检查并提示"),
        hint: t("有新版时提示，手动点下载"),
      },
      {
        value: "off",
        label: t("关闭自动更新"),
        hint: t("只在你手动点「检查更新」时查"),
      },
    ];
  }
  return [
    {
      value: "auto",
      label: t("自动下载更新（推荐）"),
      hint: isWin
        ? t("后台静默下载并校验新版本，下好后提示「重启以更新」，不点也会在下次打开时自动换上。")
        : t("后台静默下载并校验新版本，下好后提示「重启以更新」，不点也会在下次退出时自动换上。"),
    },
    {
      value: "prompt",
      label: t("仅检查并提示"),
      hint: t("定时检查新版本并在侧栏和状态栏提示，由你手动点击「下载并更新」。"),
    },
    {
      value: "off",
      label: t("关闭自动更新"),
      hint: t("不自动检查，也不在后台下载；仍可在状态栏或菜单里手动点击「检查更新」。"),
    },
  ];
}

export function DesktopUpdateSettingsGroup({
  api = desktopBridge()?.updates,
  platform = desktopBridge()?.platform ?? "",
  onCheckUpdates,
}: {
  api?: DesktopUpdatesApi | undefined;
  platform?: string;
  /** 点「立即检查更新」前关掉设置弹窗，免得右下角提示和更新弹窗被设置弹窗挡在下面 */
  onCheckUpdates?: () => void;
}) {
  const { state, busy, error, setMode } = useDesktopUpdateSettings(api);
  if (!hasSettingsApi(api) || !state) return null;
  const options = desktopUpdateModeOptions(platform);
  return (
    <div className="settings-group desktop-update-settings-group">
      <div className="settings-section-heading">
        <div>
          <h4>{t("自动更新")}</h4>
          <p>{t("控制桌面客户端如何检查和下载新版本。更新不会影响房间、消息和设置。")}</p>
        </div>
      </div>
      {state.supported ? (
        <>
          <div
            className="shortcut-selector notification-modes"
            role="radiogroup"
            aria-label={t("自动更新")}
          >
            {options.map((option) => (
              <Pressable
                key={option.value}
                role="radio"
                aria-checked={state.mode === option.value}
                className={state.mode === option.value ? "active" : ""}
                disabled={busy}
                onClick={() => void setMode(option.value)}
              >
                <span>
                  <strong>{option.label}</strong>
                  <small>{option.hint}</small>
                </span>
                <i aria-hidden="true">
                  <Icon name="check" size={14} />
                </i>
              </Pressable>
            ))}
          </div>
          {state.mode === "auto" && !state.canAutoDownload && state.autoDownloadReason && (
            <div className="desktop-autostart-approval" role="status">
              <p>{installReasonText(state.autoDownloadReason)}</p>
              <p>{t("目前只会提示有新版本，不会后台自动下载。")}</p>
            </div>
          )}
          <div className="desktop-update-settings-footer">
            <p className="settings-note">
              {state.mode === "off"
                ? t("已关闭自动检查，需要时可随时手动检查。")
                : t("启动后及每 6 小时自动检查一次，下载走上方「网络代理」设置。")}
            </p>
            {api.checkNow && (
              <Button
                size="sm"
                onClick={() => {
                  onCheckUpdates?.();
                  void checkDesktopUpdatesNow(api);
                }}
              >
                {t("立即检查更新")}
              </Button>
            )}
          </div>
        </>
      ) : (
        <p className="settings-note">
          {state.reason === "disabled"
            ? t("已通过环境变量关闭更新检查（SUPERHIVE_DESKTOP_UPDATE_CHECK=0）。")
            : t("开发版不检查更新，也无法自动下载。")}
        </p>
      )}
      {error && (
        <p className="settings-note error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
