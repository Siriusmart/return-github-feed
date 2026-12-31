import { Suspense, lazy, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { MAX_MESSAGE_LENGTH, MESSAGE_LENGTH_WARNING_RATIO } from "./collapsible-message";
import { highlightDraft } from "./draft-highlight";
import { AttachmentQuotaNotice } from "./attachment-storage";
import type { LocalAgentsState } from "./local-agents";
import { ComposerAttachments, PaperclipIcon } from "./attachments";
import { KeyCombo } from "./key-combo";
import { participantStatusLabel } from "./agent-setup";
import { Icon } from "./app-icons";
import { AvatarGlyph, avatarHueStyle } from "./avatar";
import { composerMaxHeight } from "./composer-size";
import { MessageMarkdown } from "./message-markdown-lazy";
import type { SendShortcut } from "./app-storage";
import type { ComposerState } from "./use-composer";
import { t } from "./i18n";
import { customPersona } from "./persona";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { TextArea } from "./input";
import { startPressSeries } from "./press-series";
import { Pressable } from "./pressable";
import { didPointerMove, type PointerSpot } from "./ui-utils";
import { uncoverEntry } from "./studio-cover";
import {
  VoiceButton,
  VoiceStrip,
  useVoiceHasPendingText,
  useVoicePhase,
  useVoiceSlow,
} from "./voice/voice-ui";
import { useSteadyPress } from "./voice/use-steady-press";

/** 所见即所得输入框（Tiptap）单独打包，用到时才加载；加载完之前先用纯文本输入框顶着 */
const RichComposer = lazy(() => import("./rich-composer"));

// 只让结果入口跟随输入栏的实际高度。场地、取景和滚动范围不参与这次布局。
function useStudioComposer(studio: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = ref.current;
    const main = bar?.parentElement;
    if (!studio || !bar || !main) return;
    const measure = () =>
      main.style.setProperty("--studio-composer-height", `${bar.offsetHeight}px`);
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(bar, { box: "border-box" });

    // 工位获焦或弹窗回焦时暂收长稿。点结果时保留当前高度，避免按下到松开间移走按钮。
    const focus = ({ target }: FocusEvent) => {
      if (!(target instanceof Element) || target.closest(".office-replay")) return;
      // 停靠时只看有没有盖住。工位或窗口之后再挪动，由 agent-room.tsx 重新判断。
      if (main.querySelector(".agent-room[data-dock]") && !bar.contains(target))
        return uncoverEntry(main);
      bar.toggleAttribute("data-floor-focus", Boolean(target.closest(".office-floor")));
      // 场地接着就要按输入栏的新高度避让，不能等下一帧
      measure();
    };
    main.addEventListener("focusin", focus);
    return () => {
      main.removeEventListener("focusin", focus);
      observer?.disconnect();
      main.style.removeProperty("--studio-composer-height");
      bar.removeAttribute("data-floor-focus");
    };
  }, [studio]);
  return ref;
}

// 候选贴着 @，靠右时收回输入区。3D 悬浮输入栏在转屏和开关侧栏时也要重新定位。
function useMentionPosition(mention: ComposerState["mentionContext"], studio: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    const parent = menu?.offsetParent;
    if (!menu || !(parent instanceof HTMLElement)) return;
    if (!studio && mention?.anchorX === undefined) {
      menu.style.left = "";
      return;
    }
    const position = () => {
      const bounds = parent.getBoundingClientRect();
      const room = parent.clientWidth - menu.offsetWidth;
      const left = mention?.anchorX === undefined ? 0 : mention.anchorX - bounds.left - 12;
      menu.style.left = `${Math.max(0, Math.min(left, room))}px`;
      if (studio) menu.style.setProperty("--studio-menu-space", `${bounds.top - 16}px`);
    };
    position();
    if (!studio || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(position);
    observer.observe(parent, { box: "border-box" });
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [mention, studio]);
  return ref;
}

/** 对话区底部：回到最新、@ 成员候选、回答提问提示、输入框和发送按钮 */
export function Composer({
  composer,
  studio = false,
  showJumpToBottom,
  pendingNewMessages,
  jumpToLatest,
  connectionState,
  sendShortcut,
  fingerTyping = false,
  richComposer,
  currentRoomId,
  roomCreatedAt,
  storageOwner,
  onOpenSendSettings,
  status,
}: {
  composer: ComposerState;
  studio?: boolean;
  showJumpToBottom: boolean;
  pendingNewMessages: number;
  jumpToLatest: () => void;
  connectionState: "connecting" | "online" | "offline";
  sendShortcut: SendShortcut;
  /** 只用手指打字（touch-input.ts）：回车换行、点按钮发送，不显示键盘快捷键提示 */
  fingerTyping?: boolean;
  richComposer: boolean;
  currentRoomId: string;
  /** 「管理空间」用它核对还是不是这个房间 */
  roomCreatedAt?: string | undefined;
  storageOwner?: LocalAgentsState;
  /** 点输入框下的「发送 · 换行」提示：打开设置里的「发送消息」 */
  onOpenSendSettings?: () => void;
  /** 输入框正上方的一排状态（谁在干活，见 running-chips.tsx）：不随消息滚动；「回到最新」浮在它上面 */
  status?: ReactNode;
}) {
  const {
    answering,
    answerNotice,
    failedAnswer,
    cancelAnswer,
    draft,
    setDraft,
    mentionContext,
    setMentionContext,
    activeMentionIndex,
    setActiveMentionIndex,
    composingRef,
    textareaRef,
    composerPreview,
    setComposerPreview,
    composerExpanded,
    setComposerExpanded,
    attachComposer,
    browsingHistoryRef,
    highlightRef,
    attachmentQueue,
    fileInputRef,
    attachmentNotice,
    dragActive,
    setDragActive,
    addAttachments,
    openFilePicker,
    mentionSuggestions,
    draftTooLong,
    steerTargets,
    canSend,
    canSendWithVoiceText,
    voiceSending,
    voiceSendingSteer,
    cancelPendingVoiceSend,
    setConnectionOnline,
    sendMessage,
    visibleMention,
    updateMentionContext,
    handleComposerKey,
    chooseMention,
    voice,
    focusAfterVoice,
  } = composer;
  const voicePhase = useVoicePhase(voice);
  const voiceHasPendingText = useVoiceHasPendingText(voice);
  const voiceSlow = useVoiceSlow(voice);
  // 输入框没了（会话在别处被归档、房间只能看了）就停下并取消待发：麦克风按钮都不见了，不能还在录或误发
  useLayoutEffect(
    () => () => {
      cancelPendingVoiceSend();
      voice.cancel();
    },
    [voice, cancelPendingVoiceSend],
  );
  useLayoutEffect(() => {
    setConnectionOnline(connectionState === "online");
  }, [connectionState, setConnectionOnline]);
  // 按着的时候听出来的话又进了草稿，松手不能发出去；按着的时候麦克风开了、停了，松手也不算
  const steadyPress = useSteadyPress((button) => {
    if (button.matches(".composer-mic")) return voice.turn;
    return button.matches(".composer-send, .composer-steer") ? voice.placed : undefined;
  });
  const speaking =
    voicePhase === "starting" || voicePhase === "listening" || voicePhase === "finishing";
  const canSendNow =
    connectionState === "online" &&
    !voiceSending &&
    (speaking
      ? voiceSlow
        ? canSend
        : canSend || (voiceHasPendingText && canSendWithVoiceText)
      : canSend);
  const studioRef = useStudioComposer(studio);
  const mentionMenuRef = useMentionPosition(mentionContext, studio);
  const mentionPointerRef = useRef<PointerSpot | null>(null);
  useEffect(() => {
    if (!mentionContext) mentionPointerRef.current = null;
  }, [mentionContext]);
  const composerPlaceholder =
    fingerTyping && !composer.leadAgent ? composer.shortPlaceholder : composer.composerPlaceholder;
  // 3D 房间的空输入栏收为一行。仍是同一个编辑器，输入或展开后留出完整工具栏。
  const compact =
    studio &&
    !draft &&
    !composerExpanded &&
    !composerPreview &&
    !answering &&
    !answerNotice &&
    !failedAnswer &&
    !attachmentQueue.items.length &&
    !attachmentNotice &&
    !dragActive &&
    !steerTargets.length &&
    voicePhase === "idle";
  const plainComposerInput = (
    <>
      <div
        className="composer-highlight"
        ref={highlightRef}
        aria-hidden="true"
        hidden={composerPreview}
      >
        {highlightDraft(draft).map((segment, index) =>
          segment.kind === "mention" ? (
            <mark key={index}>{segment.text}</mark>
          ) : segment.kind ? (
            <span key={index} className={`md-${segment.kind}`}>
              {segment.text}
            </span>
          ) : (
            segment.text
          ),
        )}
        {/* 末尾换行需要占位，否则高亮层比输入框少一行 */}
        {"\u200b"}
      </div>
      {/* 消息输入区：没有方框的 TextArea，外观和整块输入区一起由 composer.css 画 */}
      <TextArea
        appearance="plain"
        ref={attachComposer}
        rows={1}
        hidden={composerPreview}
        value={draft}
        onScroll={(event) => {
          if (highlightRef.current) {
            highlightRef.current.scrollTop = event.currentTarget.scrollTop;
          }
        }}
        onChange={(event) => {
          setDraft(event.target.value);
          if (!composingRef.current) {
            updateMentionContext(event.target.value, event.target.selectionStart);
          }
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false;
          updateMentionContext(event.currentTarget.value, event.currentTarget.selectionStart);
        }}
        onSelect={(event) => {
          // 粘贴触发的延迟选区事件可能和 Esc 同批到达，不能把刚关闭的候选再打开。
          if (
            studio &&
            event.nativeEvent instanceof KeyboardEvent &&
            event.nativeEvent.key === "Escape"
          )
            return;
          // 翻到的旧消息以 @某人 结尾时不弹成员列表，否则方向键会被列表接走
          if (!composingRef.current && event.currentTarget.value !== browsingHistoryRef.current) {
            updateMentionContext(event.currentTarget.value, event.currentTarget.selectionStart);
          }
        }}
        onPaste={(event) => {
          // 只接收浏览器交来的文件（截图、复制的图片）；粘贴的路径文本仍按文字处理，不去读本地文件
          const files = [...event.clipboardData.files];
          if (files.length === 0) return;
          event.preventDefault();
          addAttachments(files);
        }}
        onKeyDown={(event) => {
          // ⌘/Ctrl+Shift+E：切到预览
          if (
            (event.metaKey || event.ctrlKey) &&
            event.shiftKey &&
            event.key.toLowerCase() === "e" &&
            draft.trim()
          ) {
            event.preventDefault();
            setComposerPreview(true);
            return;
          }
          if (composingRef.current) return;
          const textarea = event.currentTarget;
          if (
            handleComposerKey(event.nativeEvent, {
              selectionStart: textarea.selectionStart,
              selectionEnd: textarea.selectionEnd,
              inCode: false,
            })
          ) {
            event.preventDefault();
          }
        }}
        placeholder={composerPlaceholder}
        // 屏幕键盘上回车键的字样跟着发送方式走：回车发送时写「发送」，否则就是换行
        enterKeyHint={sendShortcut === "enter" ? "send" : "enter"}
        aria-label={t("消息")}
        aria-autocomplete="list"
        aria-controls={mentionContext ? "mention-suggestions" : undefined}
        aria-expanded={Boolean(mentionContext)}
        aria-activedescendant={
          mentionContext && mentionSuggestions[activeMentionIndex]
            ? `mention-option-${mentionSuggestions[activeMentionIndex].id}`
            : undefined
        }
      />
    </>
  );
  return (
    <div
      ref={studioRef}
      className="composer"
      data-studio={studio ? (compact ? "compact" : "editing") : undefined}
      // 输入法组字时听出来的话先等着；组完了、编辑器收拾好（富文本要 20 毫秒）就放进去
      onCompositionEnd={() => window.setTimeout(voice.flush, 30)}
      // 按住回车的连发不算点按钮：头一下可能是在输入框里按的，不能接着点到发送、引导、麦克风
      onKeyDownCapture={(event) => {
        if (event.key === "Enter" && event.repeat && (event.target as Element).closest("button"))
          event.preventDefault();
        steadyPress.onKeyDown(event);
      }}
      onKeyUpCapture={steadyPress.onKeyUp}
      onClickCapture={steadyPress.onClick}
      // 点这几处输入栏会换布局：在原处连点，后面几下不能落到挪过来的「发送」上
      onPointerDownCapture={(event) => {
        steadyPress.onPointerDown(event);
        const target = event.target as Element;
        const mic = target.closest(".composer-mic");
        if (!mic && !target.closest(".voice-strip, .composer[data-floor-focus]")) return;
        // 麦克风是同一个按钮管开和关：点它停下以后，接着点不能又录上
        const stops = mic && !voice.startable;
        startPressSeries(event.nativeEvent, stops ? () => !voice.startable : undefined);
      }}
    >
      {showJumpToBottom && !mentionContext && (
        <Tooltip content={t("回到最新消息")}>
          <Pressable className="jump-to-bottom" aria-label={t("滚动到底部")} onClick={jumpToLatest}>
            <Icon name="arrow-down" size={16} />
          </Pressable>
        </Tooltip>
      )}
      {pendingNewMessages > 0 && !mentionContext && (
        <Pressable className="jump-pill" onClick={jumpToLatest}>
          {t("↓ {0} 条新消息", { 0: pendingNewMessages })}
        </Pressable>
      )}
      {mentionContext && (
        <div ref={mentionMenuRef} className="mention-menu" id="mention-suggestions" role="listbox">
          <div className="mention-menu-heading">
            <span>{t("提及成员")}</span>
            <small>{t("{0} 个匹配", { 0: mentionSuggestions.length })}</small>
          </div>
          {mentionSuggestions.length > 0 ? (
            <div className="mention-options">
              {mentionSuggestions.map((participant, index) => (
                <Pressable
                  role="option"
                  aria-selected={index === activeMentionIndex}
                  id={`mention-option-${participant.id}`}
                  className={`mention-option ${index === activeMentionIndex ? "active" : ""}`}
                  key={participant.id}
                  onMouseMove={(event) => {
                    // 键盘翻动使列表滚到静止的鼠标下时，浏览器也会补发鼠标事件，不能让它抢走选中项；
                    // 真实移动鼠标也只改高亮、不触发滚动
                    if (didPointerMove(mentionPointerRef, event) && index !== activeMentionIndex) {
                      setActiveMentionIndex(index, false);
                    }
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => chooseMention(participant)}
                >
                  <span
                    className={`mention-avatar ${participant.type}`}
                    style={
                      participant.type === "human"
                        ? avatarHueStyle(participant.username)
                        : undefined
                    }
                    aria-hidden="true"
                  >
                    <AvatarGlyph
                      type={participant.type}
                      name={participant.username}
                      provider={participant.provider}
                      avatar={participant.avatar}
                    />
                  </span>
                  <span className="mention-member-copy">
                    <strong>@{participant.username}</strong>
                    <small>
                      {participant.type === "agent" ? "Agent" : t("用户")} ·{" "}
                      {participantStatusLabel(participant.status)}
                      {/* 身份（擅长什么、负责什么）：挑该 @ 谁时一眼看到；放不下省略 */}
                      {customPersona(participant.persona) &&
                        ` · ${customPersona(participant.persona)}`}
                    </small>
                  </span>
                  <span
                    className={`status-dot ${participant.status}`}
                    aria-label={participantStatusLabel(participant.status)}
                  />
                </Pressable>
              ))}
            </div>
          ) : (
            <div className="mention-empty">{t("没有找到匹配的成员")}</div>
          )}
          <div className="mention-menu-footer">
            <span>
              <kbd>↑↓</kbd> {t("选择")}
            </span>
            <span>
              <kbd>Enter</kbd> {t("或")} <kbd>Tab</kbd> {t("补全")}
            </span>
            <span>
              <kbd>Esc</kbd> {t("关闭")}
            </span>
          </div>
        </div>
      )}
      {status}
      {studio && failedAnswer && !answering && !answerNotice && (
        <div className="composer-answering" role="status">
          <strong>{t("回答未送达")}</strong>
          {failedAnswer.error && (
            <Tooltip content={failedAnswer.error} overflowOnly>
              <span>{failedAnswer.error}</span>
            </Tooltip>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => composer.restorePending(failedAnswer.clientMessageId)}
          >
            {t("放回输入框")}
          </Button>
        </div>
      )}
      {answerNotice && (
        <div className="composer-answering" role="status">
          <strong>{answerNotice}</strong>
          <Button size="sm" variant="ghost" onClick={cancelAnswer}>
            {t("转为普通草稿")}
          </Button>
        </div>
      )}
      {answering && answering.roomId === currentRoomId && (
        <div className="composer-answering" role="status">
          <strong>{t("回答 @{0} 的提问", { 0: answering.senderName })}</strong>
          <span>{answering.content.replace(/\s+/g, " ")}</span>
          <IconButton
            size="sm"
            label={t("取消回答")}
            tooltip={t("取消回答，改为普通消息")}
            onClick={cancelAnswer}
          >
            <Icon name="close" size={14} />
          </IconButton>
        </div>
      )}
      <div
        className={`composer-box${dragActive ? " drag-active" : ""}`}
        onDragEnter={(event) => {
          if (event.dataTransfer.types.includes("Files")) setDragActive(true);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragActive(false);
          }
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          setDragActive(false);
          addAttachments([...event.dataTransfer.files]);
        }}
      >
        <div className="composer-uploads">
          <AttachmentQuotaNotice
            key={currentRoomId}
            roomId={currentRoomId}
            roomCreatedAt={roomCreatedAt}
            focusComposer={() => textareaRef.current?.focus({ preventScroll: true })}
            local={storageOwner}
            items={attachmentQueue.items}
            updateQuota={attachmentQueue.updateQuota}
          />
          <ComposerAttachments
            items={attachmentQueue.items}
            onRemove={attachmentQueue.remove}
            onRetry={attachmentQueue.retry}
          />
        </div>
        <div className="composer-input">
          {composerPreview && (
            <Tooltip content={t("点一下回到编辑")}>
              <div
                className="composer-preview"
                role="region"
                aria-label={t("Markdown 预览")}
                tabIndex={0}
                ref={(element) => element?.focus({ preventScroll: true })}
                style={{ maxHeight: `${composerMaxHeight(composerExpanded)}px` }}
                onKeyDown={(event) => {
                  const toggle =
                    (event.metaKey || event.ctrlKey) &&
                    event.shiftKey &&
                    event.key.toLowerCase() === "e";
                  if (event.key !== "Escape" && !toggle) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setComposerPreview(false);
                  window.requestAnimationFrame(() => textareaRef.current?.focus());
                }}
                onClick={() => {
                  setComposerPreview(false);
                  window.requestAnimationFrame(() => textareaRef.current?.focus());
                }}
              >
                {draft.trim() ? (
                  <div className="message-body">
                    <MessageMarkdown content={draft} />
                  </div>
                ) : (
                  <p className="composer-preview-empty">{t("还没有内容")}</p>
                )}
              </div>
            </Tooltip>
          )}
          {richComposer ? (
            <Suspense fallback={plainComposerInput}>
              <RichComposer
                value={draft}
                onChange={(value) => setDraft(value)}
                onMentionContext={(value, context) => {
                  // 翻到的旧消息以 @某人 结尾时不弹成员列表，否则方向键会被列表接走
                  if (value && value === browsingHistoryRef.current) return;
                  setMentionContext(visibleMention(context));
                  setActiveMentionIndex(0);
                }}
                onKeyDown={handleComposerKey}
                onPasteFiles={addAttachments}
                handleRef={attachComposer}
                placeholder={composerPlaceholder}
                expanded={composerExpanded}
                newlineOnEnter={sendShortcut === "modifier-enter"}
                ariaLabel={t("消息")}
                ariaExpanded={Boolean(mentionContext)}
                ariaControls={mentionContext ? "mention-suggestions" : undefined}
                ariaActiveDescendant={
                  mentionContext && mentionSuggestions[activeMentionIndex]
                    ? `mention-option-${mentionSuggestions[activeMentionIndex].id}`
                    : undefined
                }
              />
            </Suspense>
          ) : (
            plainComposerInput
          )}
        </div>
        <VoiceStrip
          voice={voice}
          sending={voiceSending}
          sendingSteer={voiceSendingSteer}
          onCancelSend={cancelPendingVoiceSend}
          onAction={focusAfterVoice}
        />
        <div className={`composer-footer${fingerTyping ? " finger-typing" : ""}`}>
          <Tooltip content={t("添加图片或文件（也可以粘贴截图、拖入文件）")}>
            <Pressable
              className="composer-attach"
              onClick={openFilePicker}
              aria-label={t("添加附件")}
            >
              <PaperclipIcon />
            </Pressable>
          </Tooltip>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              addAttachments([...(event.target.files ?? [])]);
              event.target.value = "";
            }}
          />
          {(attachmentNotice ||
            attachmentQueue.items.some((item) => item.status === "error" && !item.quota)) && (
            <span className="composer-notice" role="status">
              {attachmentNotice ?? t("有附件上传失败，请重试或移除后再发送")}
            </span>
          )}
          {!richComposer && (draft.trim() || composerPreview) && (
            <Tooltip
              content={composerPreview ? t("回到编辑") : t("预览 Markdown 效果")}
              shortcut={["Mod", "Shift", "E"]}
            >
              <Pressable
                className={`composer-tool ${composerPreview ? "active" : ""}`}
                aria-pressed={composerPreview}
                onClick={() => {
                  setComposerPreview((value) => !value);
                  if (composerPreview) {
                    window.requestAnimationFrame(() => textareaRef.current?.focus());
                  }
                }}
              >
                {composerPreview ? t("编辑") : t("预览")}
              </Pressable>
            </Tooltip>
          )}
          <Tooltip
            content={
              composerExpanded
                ? t("收起输入框，回到普通高度")
                : t("把输入框拉高到约半屏，写长内容更方便；发送后自动收回")
            }
          >
            <Pressable
              className={`composer-tool composer-expand ${composerExpanded ? "active" : ""}`}
              aria-pressed={composerExpanded}
              aria-label={composerExpanded ? t("收起输入框") : t("展开输入框")}
              onClick={() => {
                setComposerExpanded((value) => !value);
                window.requestAnimationFrame(() => textareaRef.current?.focus());
              }}
            >
              <Icon name={composerExpanded ? "minimize" : "maximize"} size={15} />
              <span>{composerExpanded ? t("收起") : t("展开")}</span>
            </Pressable>
          </Tooltip>
          {!fingerTyping && studio && (
            <IconButton
              label={t("更改发送快捷键")}
              disabled={!onOpenSendSettings}
              onClick={onOpenSendSettings}
            >
              <Icon name="keyboard" size={16} />
            </IconButton>
          )}
          {!fingerTyping && !studio && (
            <span className="composer-hint">
              <Tooltip content={t("更改发送快捷键")}>
                <Button
                  variant="ghost"
                  size="sm"
                  className="composer-hint-button"
                  aria-label={t("更改发送快捷键")}
                  disabled={!onOpenSendSettings}
                  onClick={onOpenSendSettings}
                >
                  {/* 按当前发送方式显示：⌘↵ 发送 · ↵ 换行，或 ↵ 发送 · ⇧↵ 换行 */}
                  {t("{0} 发送 · {1} 换行")
                    .split(/(\{[01]\})/)
                    .map((part, index) => {
                      const keys =
                        sendShortcut === "modifier-enter"
                          ? { "{0}": ["Mod", "Enter"], "{1}": ["Enter"] }
                          : { "{0}": ["Enter"], "{1}": ["Shift", "Enter"] };
                      return part === "{0}" || part === "{1}" ? (
                        <KeyCombo key={index} keys={keys[part]} />
                      ) : (
                        part
                      );
                    })}
                </Button>
              </Tooltip>
            </span>
          )}
          {/* 收稿时仍要看得到发送会带上的附件和回答对象。 */}
          {studio && (answering || attachmentQueue.items.length > 0) && (
            <span className="composer-brief" data-answering={answering ? "" : undefined}>
              {attachmentQueue.items.length > 0 && (
                <span>{t("{0} 个附件", { 0: attachmentQueue.items.length })}</span>
              )}
              {answering && <span>{t("回答 @{0} 的提问", { 0: answering.senderName })}</span>}
            </span>
          )}
          {/* 切换会话时换掉按钮，避免在旧会话按下、在新会话松开时发送另一份草稿。 */}
          <div className="composer-actions" key={composer.draftRoom}>
            {draftTooLong ? (
              <span className="char-count danger" role="alert">
                {t("超出 {0} 字，无法发送", {
                  0: (draft.trim().length - MAX_MESSAGE_LENGTH).toLocaleString(),
                })}
              </span>
            ) : (
              draft.length > MAX_MESSAGE_LENGTH * MESSAGE_LENGTH_WARNING_RATIO && (
                <span className="char-count">
                  {draft.length.toLocaleString()}/{MAX_MESSAGE_LENGTH.toLocaleString()}
                </span>
              )
            )}
            {steerTargets.length > 0 && (
              <Tooltip
                content={
                  voiceSendingSteer
                    ? t("正在收尾并引导…")
                    : voiceSending
                      ? t("正在收尾并发送…")
                      : t("{0} 正在执行任务：发出后直接用来引导它当前的任务，不排队", {
                          0: steerTargets.map((name) => `@${name}`).join(t("、")),
                        })
                }
              >
                <Pressable
                  className="composer-steer"
                  onClick={() => sendMessage(true)}
                  disabled={!canSendNow}
                  aria-busy={voiceSendingSteer || undefined}
                  data-voice-sending={voiceSendingSteer ? "" : undefined}
                >
                  {t("引导")}
                </Pressable>
              </Tooltip>
            )}
            <VoiceButton voice={voice} phase={voicePhase} onAction={focusAfterVoice} />
            <Tooltip
              content={
                answerNotice ??
                (voiceSending
                  ? voiceSendingSteer
                    ? t("正在收尾并引导…")
                    : t("正在收尾并发送…")
                  : speaking && canSendNow
                    ? t("结束语音并发送")
                    : t("发送"))
              }
              shortcut={sendShortcut === "modifier-enter" ? ["Mod", "Enter"] : ["Enter"]}
            >
              <Pressable
                className="composer-send"
                aria-label={t("发送")}
                onClick={() => sendMessage()}
                disabled={!canSendNow}
                aria-busy={(voiceSending && !voiceSendingSteer) || undefined}
                data-voice-sending={voiceSending && !voiceSendingSteer ? "" : undefined}
              >
                <Icon name={voiceSending && !voiceSendingSteer ? "clock" : "arrow-up"} size={18} />
              </Pressable>
            </Tooltip>
          </div>
        </div>
      </div>
    </div>
  );
}
