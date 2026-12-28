import { Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage } from "@superhive/protocol";
import { buildShareMarkdown, downloadFile, formatShareTimestamp, shareFilename } from "./share";
import { copyTextToClipboard } from "./clipboard";
import { AvatarGlyph, avatarHueStyle } from "./avatar";
import { MessageMarkdown } from "./message-markdown-lazy";
import { t } from "./i18n";
import { Button } from "./button";
import { Icon } from "./app-icons";
import { MailNoticeCard, mailCountOf, mailNoticeOf, mailPlainText, mailboxOf } from "./mail-notice";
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
}: {
  messages: ChatMessage[];
  currentRoomId: string;
  currentRoomName: string;
  captureShareScroll: (entering: boolean) => (() => void) | undefined;
}) {
  const [shareMode, setSharing] = useState(false);
  const restoreScroll = useRef<(() => void) | undefined>(undefined);
  const [selectedMessageIds, setSelectedMessageIds] = useState<ReadonlySet<string>>(new Set());
  const [shareBusy, setShareBusy] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<string>();
  const shareCardRef = useRef<HTMLDivElement>(null);
  const selectedMessages = useMemo(
    () => messages.filter((message) => selectedMessageIds.has(message.id) && !message.deletedAt),
    [messages, selectedMessageIds],
  );

  function setShareMode(next: boolean) {
    if (next === shareMode) return;
    restoreScroll.current = captureShareScroll(next);
    setSharing(next);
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

  function toggleSelectAllMessages() {
    setSelectedMessageIds((previous) =>
      previous.size === messages.length
        ? new Set()
        : new Set(messages.map((message) => message.id)),
    );
  }

  function exitShareMode() {
    setShareMode(false);
    setSelectedMessageIds(new Set());
    setShareFeedback(undefined);
  }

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
    setShareBusy(true);
    setShareFeedback(undefined);
    try {
      const { toPng } = await import("html-to-image");
      const dataUrl = await toPng(node, { pixelRatio: 2 });
      const anchor = document.createElement("a");
      anchor.href = dataUrl;
      anchor.download = shareFilename(currentRoomId, "png");
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setShareFeedback(t("图片已导出"));
    } catch {
      setShareFeedback(t("图片导出失败，请重试。"));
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
}: {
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
    toggleSelectAllMessages,
    exitShareMode,
    copyShareMarkdown,
    downloadShareMarkdown,
    exportShareImage,
  } = share;
  return (
    <>
      {shareMode && (
        <div className="share-bar" role="toolbar" aria-label={t("分享选中的消息")}>
          <span className="share-count" role="status">
            {t("已选 {0} 条", { 0: selectedMessages.length })}
          </span>
          <Button onClick={toggleSelectAllMessages}>
            {messages.length > 0 && selectedMessageIds.size === messages.length
              ? t("清空")
              : t("全选")}
          </Button>
          <Button
            disabled={selectedMessages.length === 0 || shareBusy}
            onClick={() => void copyShareMarkdown()}
          >
            {t("复制 Markdown")}
          </Button>
          <Button
            disabled={selectedMessages.length === 0 || shareBusy}
            onClick={downloadShareMarkdown}
          >
            {t("下载 .md")}
          </Button>
          <Button
            disabled={selectedMessages.length === 0 || shareBusy}
            onClick={() => void exportShareImage()}
          >
            {shareBusy ? t("导出中…") : t("导出图片")}
          </Button>
          {shareFeedback && (
            <span className="share-feedback" role="status">
              {shareFeedback}
            </span>
          )}
          <Button variant="ghost" className="share-exit" onClick={exitShareMode}>
            {t("退出")}
          </Button>
        </div>
      )}
      {shareMode && selectedMessages.length > 0 && (
        <div className="share-card-stage" aria-hidden="true">
          <div ref={shareCardRef} className="share-card">
            <header className="share-card-header">
              <strong># {currentRoomName}</strong>
              <span>{t("SUPERHIVE · 对话分享")}</span>
            </header>
            {selectedMessages.map((message) => {
              const mail = message.kind === "mail";
              const notice = mail ? mailNoticeOf(message) : undefined;
              const mailbox = mail ? mailboxOf(message) : undefined;
              const count = mail ? mailCountOf(message) : 0;
              return (
                <div
                  key={message.id}
                  className={`share-card-message ${message.senderType} ${mail ? "mail-notice" : ""}`}
                  style={
                    message.senderType === "human" ? avatarHueStyle(message.senderName) : undefined
                  }
                >
                  {mail ? (
                    <span className="share-card-avatar mail-notice-avatar">
                      <Icon name="mail" size={16} />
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
                          : message.senderName}
                      </strong>
                      {mailbox && <span className="share-card-mailbox">{mailbox}</span>}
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
                          fallback={<p className="message-body-fallback">{message.content}</p>}
                        >
                          <MessageMarkdown content={message.content} />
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
