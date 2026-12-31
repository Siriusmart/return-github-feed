import { useEffect, useRef, useSyncExternalStore, type MouseEvent } from "react";
import { Icon } from "../app-icons";
import { Button, IconButton } from "../button";
import { desktopBridge } from "../desktop-bridge";
import { t } from "../i18n";
import { endPressSeries, isDirectClick } from "../press-series";
import { Pressable } from "../pressable";
import { Tooltip } from "../tooltip";
import { voiceBlocked } from "./use-voice-input";
import type { VoiceInput, VoiceNotice, VoiceState } from "./voice-input";

/** 只在换了阶段时重画；说话时变化很快的部分由 VoiceStrip 自己订阅 */
export function useVoicePhase(voice: VoiceInput): VoiceState["phase"] {
  return useSyncExternalStore(voice.subscribe, voice.getPhase);
}

/** 只在「是否存在未落稿的识别中文字或待插入队列」翻转时重画 */
export function useVoiceHasPendingText(voice: VoiceInput): boolean {
  return useSyncExternalStore(voice.subscribe, voice.getHasPendingText);
}

/** 只在收尾进入超时慢态时重画 */
export function useVoiceSlow(voice: VoiceInput): boolean {
  return useSyncExternalStore(voice.subscribe, voice.getSlow);
}

/** 不是出错，只是告诉人一声 */
const CALM = new Set<VoiceNotice>(["ready", "limit", "quiet"]);
/** 再点一次可能就好了的 */
const RETRYABLE = new Set<VoiceNotice>([
  "denied",
  "no-mic",
  "mic-busy",
  "download-network",
  "download-corrupt",
  "download-disk",
  "failed",
]);

function noticeText(notice: VoiceNotice): string {
  switch (notice) {
    case "ready":
      return t("语音模型下载好了，点麦克风开始说话");
    case "insecure":
      return t(
        "浏览器只让 https 或本机地址用麦克风。请换 https 地址打开，或在运行 Hive 的电脑上用",
      );
    case "unsupported":
      return t("这个浏览器不能录音，请换新版 Chrome、Edge、Safari 或 Firefox");
    case "disabled":
      return t("这个 Hive 还没有语音输入，更新后再试");
    case "denied":
      return desktopBridge()
        ? t("没有麦克风权限。请在系统设置的隐私选项里允许 SuperHive 使用麦克风")
        : t("没有麦克风权限。请在浏览器地址栏的网站设置里允许使用麦克风");
    case "no-mic":
      return t("没找到麦克风，接上后再试");
    case "mic-busy":
      return t("麦克风打不开，可能被别的程序占用了");
    case "download-network":
      return t("语音模型没下载成，请检查运行 Hive 的电脑能不能上网、要不要代理");
    case "download-corrupt":
      return t("下载到的语音模型不完整，请重试");
    case "download-disk":
      return t("语音模型存不下来，请检查运行 Hive 的电脑的磁盘空间");
    case "limit":
      return t("一次最多说 5 分钟，已经停下。点麦克风可以接着说");
    case "quiet":
      return t("一分钟没听到说话，已关掉麦克风");
    case "interrupted":
      return t("录音中断了，前面说的在输入框里");
    case "failed":
      return t("语音识别没能启动，请重试");
  }
}

function toggleVoice(voice: VoiceInput, event: MouseEvent) {
  // 键盘重新开录后，「完成」回到上轮的原位。第一次点它就要能停。
  if (voice.startable && isDirectClick(event.nativeEvent)) endPressSeries();
  voice.toggle();
}

/** 附件旁边的麦克风：点一下开始说，再点一下结束 */
export function VoiceButton({
  voice,
  phase,
  onAction,
}: {
  voice: VoiceInput;
  phase: VoiceState["phase"];
  onAction: () => void;
}) {
  const recording = phase === "starting" || phase === "listening";
  // 用不了时变灰；照样能点，点了在输入框里写明原因（手机上没有悬停提示）
  const blocked = voiceBlocked();
  const button = useRef<HTMLButtonElement>(null);
  // 兜底：不管哪处样式把按钮藏了，看不见就不能还在录；说过的话照样写完。弹窗盖在上面不算藏
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      if (button.current?.checkVisibility?.({ visibilityProperty: true }) === false) voice.finish();
    }, LOOK_MS);
    return () => clearInterval(timer);
  }, [recording, voice]);
  return (
    <Tooltip
      content={
        blocked
          ? noticeText(blocked)
          : recording
            ? t("结束语音输入")
            : t("语音输入（中英文都能听，在这台设备上识别）")
      }
    >
      <Pressable
        ref={button}
        className={`composer-attach composer-mic${blocked ? " unavailable" : ""}`}
        aria-label={recording ? t("结束语音输入") : t("语音输入")}
        aria-pressed={recording}
        // 收尾多半只要一两秒，等它把话写完；等久了状态条上可以选不等
        disabled={phase === "finishing"}
        // 不抢输入框的焦点：手机上键盘开着就开着
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          toggleVoice(voice, event);
          onAction();
        }}
      >
        <Icon name="mic" size={18} />
      </Pressable>
    </Tooltip>
  );
}

/** 多久看一次麦克风按钮还在不在 */
const LOOK_MS = 500;

/** 按状态条上的按钮不抢焦点：在 3D 房间里焦点一挪，输入栏会换布局，按下和松开就不在同一个按钮上了 */
function keepFocus(event: MouseEvent) {
  if ((event.target as Element).closest("button")) event.preventDefault();
}

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(0);

/** 输入框里、工具条上面的一条：下载进度、正在听到的话、出错的原因 */
export function VoiceStrip({
  voice,
  sending = false,
  sendingSteer = false,
  onCancelSend,
  onAction,
}: {
  voice: VoiceInput;
  /** 已触发直接发送/引导，正在等尾音落稿后自动发出 */
  sending?: boolean;
  sendingSteer?: boolean;
  onCancelSend?: () => void;
  onAction: () => void;
}) {
  const state = useSyncExternalStore(voice.subscribe, voice.getState);
  // 点完这些按钮多半就没了，焦点要交回输入框，不然接着按回车、Esc 没反应
  const act = (action: (event: MouseEvent) => void) => (event: MouseEvent) => {
    action(event);
    onAction();
  };
  if (state.phase === "idle") return null;
  if (state.phase === "notice") {
    const calm = CALM.has(state.notice);
    return (
      <div className={`voice-strip${calm ? "" : " failed"}`} onMouseDown={keepFocus}>
        <Icon name={calm ? "mic" : "alert"} size={15} />
        <span className="voice-strip-text" role="status">
          {noticeText(state.notice)}
        </span>
        {RETRYABLE.has(state.notice) && (
          // 和「完成」用不同的 key：换成另一个按钮，连点「重试」不会接着点到「完成」
          <Button
            key="retry"
            size="sm"
            variant="ghost"
            onClick={act((event) => toggleVoice(voice, event))}
          >
            {t("重试")}
          </Button>
        )}
        <IconButton size="sm" label={t("关闭")} onClick={act(() => voice.cancel())}>
          <Icon name="close" size={14} />
        </IconButton>
      </div>
    );
  }
  if (state.phase === "downloading") {
    const done = state.total ? state.received / state.total : 0;
    return (
      <div className="voice-strip" onMouseDown={keepFocus}>
        <Icon name="download" size={15} />
        <span className="voice-strip-text">
          {t("第一次用，正在下载语音模型 {0} / {1} MB", {
            0: megabytes(state.received),
            1: megabytes(state.total),
          })}
        </span>
        <IconButton
          size="sm"
          label={t("关闭")}
          tooltip={t("先不等了，会在后台下载完")}
          onClick={act(() => voice.cancel())}
        >
          <Icon name="close" size={14} />
        </IconButton>
        <span
          className="voice-strip-progress"
          role="progressbar"
          aria-label={t("下载语音模型")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(done * 100)}
        >
          <span style={{ transform: `scaleX(${done})` }} />
        </span>
      </div>
    );
  }
  const partial = state.phase === "starting" ? "" : state.partial;
  const finishingToSend = state.phase === "finishing" && sending && !state.slow;
  const hint =
    state.phase === "starting"
      ? t("正在打开麦克风…")
      : state.phase === "finishing"
        ? finishingToSend
          ? sendingSteer
            ? t("正在写完最后一句并引导…")
            : t("正在写完最后一句并发送…")
          : t("正在写完最后一句…")
        : state.silent
          ? t("一直没有声音，检查一下麦克风有没有静音、选对了没有")
          : t("请说话，可直接发送或点「完成」");
  return (
    <div className="voice-strip speaking" onMouseDown={keepFocus}>
      <VoiceLevel voice={voice} />
      {/* 还没定下来的字一直在变，不让读屏跟着念；定下来的进了输入框再听 */}
      {partial ? (
        <span className="voice-strip-text partial">
          <span>{partial}</span>
        </span>
      ) : (
        <span className="voice-strip-text" role="status">
          {hint}
        </span>
      )}
      {state.phase === "listening" && (
        <Button key="done" size="sm" variant="ghost" onClick={act(() => voice.finish())}>
          {t("完成")}
        </Button>
      )}
      {finishingToSend && onCancelSend && (
        <Tooltip content={t("停止自动发送，保留草稿继续编辑")}>
          <Button key="cancel-send" size="sm" variant="ghost" onClick={act(onCancelSend)}>
            {t("取消发送")}
          </Button>
        </Tooltip>
      )}
      {state.phase === "finishing" && state.slow && (
        <Tooltip content={t("没写完的几句不要了")}>
          <Button key="abandon" size="sm" variant="ghost" onClick={act(() => voice.abandon())}>
            {t("不等了")}
          </Button>
        </Tooltip>
      )}
    </div>
  );
}

/** 跟着音量跳的几根竖条：一眼看出有没有收到声音 */
function VoiceLevel({ voice }: { voice: VoiceInput }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(
    () =>
      voice.onLevel((peak) => {
        // 说话的音量多在 0.02–0.3，开方后小声也看得出在动
        ref.current?.style.setProperty(
          "--voice-level",
          Math.min(1, Math.sqrt(peak) * 1.4).toFixed(2),
        );
      }),
    [voice],
  );
  return (
    <span ref={ref} className="voice-level" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
