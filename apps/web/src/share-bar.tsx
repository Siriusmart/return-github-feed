import { createPortal } from "react-dom";
import { AppDialog } from "./app-dialog";
import { Input } from "./input";
import { Checkbox } from "./checkbox";
import { SELECT_FILTER_THRESHOLD } from "./select";
import { messageBodyContent } from "./server-text";
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage } from "@superhive/protocol";
import { buildShareMarkdown, downloadFile, formatShareTimestamp, shareFilename } from "./share";
import { copyTextToClipboard } from "./clipboard";
import { AvatarGlyph, avatarHueStyle } from "./avatar";
import { MessageMarkdown } from "./message-markdown-lazy";
import { t } from "./i18n";
import { isUnchecked, type UncheckedRange } from "./history-gap";
import { Button } from "./button";
import { Icon } from "./app-icons";
import { MailNoticeCard, mailCountOf, mailNoticeOf, mailPlainText, mailboxOf } from "./mail-notice";
import { scheduleTriggerMeta } from "./schedule-fold";
import type { TimeFormat } from "./app-storage";
import { useTimeFormat, type TimeOptions } from "./message-time";

/**
 * 分享卡片里多封新邮件每行的时间：卡片是导出去给别人看的，过几天再看「昨天」就不对了，
 * 所以按那条提醒的日期算——和提醒同一天的只写时分（卡片头上有完整日期），别的天写几月几号，不写昨天、前天；
 * 跟 12/24 小时制
 */
function shareMailTimeOptions(message: ChatMessage, timeFormat: TimeFormat): TimeOptions {
  return { now: new Date(message.createdAt), timeFormat, dayWords: false };
}

/** 分享模式：选中若干条消息，复制或下载成 Markdown，或导出成图片 */
export function useShareSelection({
  messages,
  currentRoomId,
  currentRoomName,
  captureShareScroll,
  studioScope,
  onStudioEnter,
  unchecked = [],
  synced = true,
}: {
  /** 重连后还没和服务器核对过的几段：里面可能有断线期间撤回、清理掉的，核对完才能导出 */
  unchecked?: readonly UncheckedRange[] | undefined;
  /** 断线了，或刚换回这个房间、还没连上：撤回和清理都还不知道，也不能导出 */
  synced?: boolean;
  studioScope?: string | undefined;
  /** 工作室进入分享时取消未完成的旧定位并关闭消息详情，避免详情晚到后叠在分享上。 */
  onStudioEnter?: (() => void) | undefined;
  messages: ChatMessage[];
  currentRoomId: string;
  currentRoomName: string;
  captureShareScroll: (entering: boolean) => (() => void) | undefined;
}) {
  // 工作室的分享选区只在当前房间、当前会话有效，且不触碰底下对话流的滚动位置。
  const [sharing, setSharing] = useState<{ scope?: string | undefined }>();
  const shareMode = Boolean(sharing);
  const restoreScroll = useRef<(() => void) | undefined>(undefined);
  const [selectedMessageIds, setSelectedMessageIds] = useState<ReadonlySet<string>>(new Set());
  const [shareBusy, setShareBusy] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<string>();
  const shareCardRef = useRef<HTMLDivElement>(null);
  const selectedMessages = useMemo(
    () => messages.filter((message) => selectedMessageIds.has(message.id) && !message.deletedAt),
    [messages, selectedMessageIds],
  );
  const checking = useMemo(
    () => synced && selectedMessages.some((message) => isUnchecked(unchecked, message)),
    [selectedMessages, unchecked, synced],
  );
  const offline = !synced && selectedMessages.length > 0;

  function setShareMode(next: boolean) {
    if (next === shareMode) return;
    if (next && studioScope !== undefined) onStudioEnter?.();
    if (!studioScope && !sharing?.scope) restoreScroll.current = captureShareScroll(next);
    setSharing(next ? { scope: studioScope } : undefined);
  }

  useLayoutEffect(() => {
    restoreScroll.current?.();
    restoreScroll.current = undefined;
  }, [shareMode]);

  function toggleMessageSelected(messageId: string) {
    setSelectedMessageIds((previous) => {
      const next = new Set(previous);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  }

  /** 全选只加上正在看的这些，之前在别处选的留着；都选上了再点就是清空，全部去掉，不留看不见的 */
  function toggleSelectAllMessages(scope: readonly ChatMessage[], filtered = false) {
    setSelectedMessageIds((previous) => {
      const clear = scope.every(({ id }) => previous.has(id));
      if (clear && !filtered) return new Set();
      // 工作室里的全选和清空只作用于筛选结果，不改变其他已选消息。
      const next = new Set(previous);
      for (const { id } of scope) {
        if (clear) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  function exitShareMode() {
    setShareMode(false);
    setSelectedMessageIds(new Set());
    setShareFeedback(undefined);
  }

  if (sharing && sharing.scope !== studioScope) exitShareMode();

  async function copyShareMarkdown() {
    try {
      await copyTextToClipboard(buildShareMarkdown(selectedMessages, currentRoomName));
      setShareFeedback(t("Markdown 已复制到剪贴板"));
    } catch {
      setShareFeedback(t("复制失败：剪贴板不可用"));
    }
  }

  function downloadShareMarkdown() {
    downloadFile(
      shareFilename(currentRoomId, "md"),
      new Blob([buildShareMarkdown(selectedMessages, currentRoomName)], {
        type: "text/markdown;charset=utf-8",
      }),
    );
    setShareFeedback(t("已下载 Markdown 文件"));
  }

  async function exportShareImage() {
    const node = shareCardRef.current;
    if (!node) return;
    // 工作室弹窗可能在加载导出模块或绘制图片时已关闭，脱离页面的卡片没有尺寸。
    const dismissed = () => studioScope !== undefined && shareCardRef.current !== node;
    setShareBusy(true);
    setShareFeedback(undefined);
    try {
      const { toPng } = await import("html-to-image");
      if (dismissed()) return;
      const dataUrl = await toPng(node, { pixelRatio: 2 });
      if (dismissed()) return;
      const anchor = document.createElement("a");
      anchor.href = dataUrl;
      anchor.download = shareFilename(currentRoomId, "png");
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setShareFeedback(t("图片已导出"));
    } catch {
      if (!dismissed()) setShareFeedback(t("图片导出失败，请重试。"));
    } finally {
      setShareBusy(false);
    }
  }

  return {
    shareMode,
    setShareMode,
    selectedMessageIds,
    shareBusy,
    shareFeedback,
    shareCardRef,
    selectedMessages,
    checking,
    offline,
    toggleMessageSelected,
    toggleSelectAllMessages,
    exitShareMode,
    copyShareMarkdown,
    downloadShareMarkdown,
    exportShareImage,
  };
}

export type ShareSelection = ReturnType<typeof useShareSelection>;

/** 分享模式下对话区底部的工具条，和导出图片时离屏渲染的分享卡片 */
export function ShareBar({
  share,
  messages,
  currentRoomName,
  agentAvatarByName,
  studio = false,
}: {
  studio?: boolean;
  share: ShareSelection;
  messages: ChatMessage[];
  currentRoomName: string;
  agentAvatarByName: ReadonlyMap<string, string | undefined>;
}) {
  const timeFormat = useTimeFormat();
  const {
    shareMode,
    selectedMessageIds,
    shareBusy,
    shareFeedback,
    shareCardRef,
    selectedMessages,
    checking,
    offline,
    toggleSelectAllMessages,
    exitShareMode,
    copyShareMarkdown,
    downloadShareMarkdown,
    exportShareImage,
  } = share;
  const disabled = selectedMessages.length === 0 || shareBusy || checking || offline;
  const status = offline
    ? t("连上并核对后才能导出")
    : checking
      ? t("正在核对，核对完才能导出")
      : shareFeedback;
  return (
    <>
      {shareMode && (
        <div className="share-bar" role="toolbar" aria-label={t("分享选中的消息")}>
          <span className="share-count" role="status">
            {t("已选 {0} 条", { 0: selectedMessages.length })}
          </span>
          <Button
            onClick={() => toggleSelectAllMessages(messages, studio)}
            disabled={studio && !messages.length}
          >
            {messages.length > 0 && messages.every(({ id }) => selectedMessageIds.has(id))
              ? t("清空")
              : t("全选")}
          </Button>
          <Button disabled={disabled} onClick={() => void copyShareMarkdown()}>
            {t("复制 Markdown")}
          </Button>
          <Button disabled={disabled} onClick={downloadShareMarkdown}>
            {t("下载 .md")}
          </Button>
          <Button disabled={disabled} onClick={() => void exportShareImage()}>
            {shareBusy ? t("导出中…") : t("导出图片")}
          </Button>
          {status && (
            <span className="share-feedback" role="status">
              {status}
            </span>
          )}
          <Button variant="ghost" className="share-exit" onClick={exitShareMode}>
            {studio ? t("关闭") : t("退出")}
          </Button>
        </div>
      )}
      {shareMode && selectedMessages.length > 0 && (
        <div className="share-card-stage" aria-hidden="true" inert={studio}>
          <div ref={shareCardRef} className="share-card">
            <header className="share-card-header">
              <strong># {currentRoomName}</strong>
              <span>{t("SUPERHIVE · 对话分享")}</span>
            </header>
            {selectedMessages.map((message) => {
              const mail = message.kind === "mail";
              const schedule = message.kind === "schedule";
              const scheduleMeta = schedule ? scheduleTriggerMeta(message) : undefined;
              const notice = mail ? mailNoticeOf(message) : undefined;
              const mailbox = mail ? mailboxOf(message) : undefined;
              const count = mail ? mailCountOf(message) : 0;
              return (
                <div
                  key={message.id}
                  className={`share-card-message ${message.senderType} ${mail ? "mail-notice" : ""} ${schedule ? "schedule-notice" : ""}`}
                  style={
                    message.senderType === "human" && !mail && !schedule
                      ? avatarHueStyle(message.senderName)
                      : undefined
                  }
                >
                  {mail ? (
                    <span className="share-card-avatar mail-notice-avatar">
                      <Icon name="mail" size={16} />
                    </span>
                  ) : schedule ? (
                    <span className="share-card-avatar schedule-notice-avatar">
                      <Icon name="clock" size={15} />
                    </span>
                  ) : (
                    <span className={`share-card-avatar ${message.senderType}`}>
                      <AvatarGlyph
                        type={message.senderType}
                        name={message.senderName}
                        avatar={agentAvatarByName.get(message.senderName.toLocaleLowerCase())}
                      />
                    </span>
                  )}
                  <div className="share-card-body">
                    <header>
                      <strong>
                        {mail
                          ? count > 1
                            ? t("{0} 封新邮件", { 0: count })
                            : t("新邮件")
                          : schedule
                            ? t("定时触发")
                            : message.senderName}
                      </strong>
                      {mailbox && <span className="share-card-mailbox">{mailbox}</span>}
                      {scheduleMeta?.agent && (
                        <span className="share-card-mailbox">@{scheduleMeta.agent}</span>
                      )}
                      {message.senderType === "agent" && <b>Agent</b>}
                      <time dateTime={message.createdAt}>
                        {formatShareTimestamp(message.createdAt)}
                      </time>
                      <span className="share-card-seq">#{message.seq}</span>
                    </header>
                    <div className={`message-body ${notice ? "mail-notice-body" : ""}`}>
                      {notice ? (
                        <MailNoticeCard
                          notice={notice}
                          timeOptions={shareMailTimeOptions(message, timeFormat)}
                        />
                      ) : message.kind === "mail" ? (
                        <p className="message-plain">{mailPlainText(message.content)}</p>
                      ) : (
                        <Suspense
                          fallback={
                            <p className="message-body-fallback">
                              {scheduleMeta?.structured ? scheduleMeta.task : message.content}
                            </p>
                          }
                        >
                          <MessageMarkdown
                            content={scheduleMeta?.structured ? scheduleMeta.task : message.content}
                            deferImages={studio}
                          />
                        </Suspense>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
            <footer className="share-card-footer">
              <span>{t("导出于 {0}", { 0: formatShareTimestamp(new Date().toISOString()) })}</span>
              <span>SuperHive</span>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}

/** 用当前话题已加载的消息选择分享内容，和对话流共用选区及导出逻辑。 */
export function StudioShareDialog(props: Parameters<typeof ShareBar>[0]) {
  if (!props.share.shareMode) return null;
  return <StudioSharePicker {...props} />;
}

function StudioSharePicker(props: Parameters<typeof ShareBar>[0]) {
  const { messages, share } = props;
  const dialog = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const rows = useMemo(
    () =>
      messages
        .filter((m) => !m.deletedAt)
        .reverse()
        .map((m) => ({
          message: m,
          text: [messageBodyContent(m), ...(m.attachments ?? []).map((a) => a.name)]
            .filter(Boolean)
            .join("\n"),
        })),
    [messages],
  );
  const shown = needle
    ? rows.filter(({ message, text }) =>
        [message.senderName, "#" + message.seq, text].some((part) =>
          part.toLocaleLowerCase().includes(needle),
        ),
      )
    : rows;
  useEffect(() => {
    // 等「更多」菜单归还焦点并由 AppDialog 记录入口。撤回移除勾选行或导出禁用按钮时，
    // 焦点回到弹窗本身，让 Esc 和 Tab 仍然可用，避免回车触发别的操作。
    const panel = dialog.current;
    const active = document.activeElement;
    if (active === document.body || (active?.matches(":disabled") && panel?.contains(active)))
      panel?.focus({ preventScroll: true });
  }, [rows, query, share.shareBusy, share.checking, share.offline, share.selectedMessages]);
  return createPortal(
    <AppDialog
      size="md"
      dialogRef={dialog}
      title={t("分享对话")}
      className="studio-message-dialog"
      bodyClassName="studio-share-list"
      tabThroughButtons
      toolbar={
        (rows.length > SELECT_FILTER_THRESHOLD || query) && (
          <Input
            type="search"
            value={query}
            aria-label={t("搜索消息")}
            placeholder={t("搜索消息")}
            onClear={() => setQuery("")}
            onChange={(event) => setQuery(event.target.value)}
          />
        )
      }
      footer={<ShareBar {...props} studio messages={shown.map(({ message }) => message)} />}
      onClose={share.exitShareMode}
    >
      {shown.map(({ message, text }) => (
        <label className="studio-share-item" key={message.id}>
          <Checkbox
            checked={share.selectedMessageIds.has(message.id)}
            onChange={() => share.toggleMessageSelected(message.id)}
          />
          <span>
            <strong>{message.senderName}</strong> <small>#{message.seq}</small>
            <span dir="auto">{text}</span>
          </span>
        </label>
      ))}
      {!shown.length && (
        <p role="status">{needle ? t("没有找到，换个词试试。") : t("这个范围里还没有消息。")}</p>
      )}
    </AppDialog>,
    document.body,
  );
}
