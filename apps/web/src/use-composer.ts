import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject, SetStateAction } from "react";
import { flushSync } from "react-dom";
import { sessionReadKey } from "@superhive/protocol";
import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import {
  applyMention,
  draftMentions,
  filterMentionParticipants,
  recentMentionOrder,
  findMentionContext,
  type MentionContext,
} from "./mention-autocomplete";
import { createClientMessageId } from "./client-id";
import { composerHistory, stepComposerHistory } from "./composer-history";
import type { ComposerHandle, ComposerKeyInfo } from "./rich-composer";
import { MAX_MESSAGE_LENGTH } from "./collapsible-message";
import { useAttachmentQueue } from "./attachments";
import { desktopBridge } from "./desktop-bridge";
import { pickedToFiles } from "./desktop-files";
import { t } from "./i18n";
import {
  storedUsernameKey,
  storedAutoSaveDraftKey,
  storedBoolean,
  draftStorageKey,
  type SendShortcut,
} from "./app-storage";
import { initialRoomId } from "./rooms";
import { resizeComposer, highlightOffsetX } from "./composer-size";
import { buildQuoteBlock, draftQuotes, insertQuote } from "./message-quote";
import { isFingerTyping } from "./touch-input";
import { STEERABLE_PROVIDERS, waitingInvocationForQuestion } from "./invocations";
import type { PendingMessages, PendingPayload } from "./pending-messages";
import { muteUntilReleased } from "./voice/held-keys";
import { useVoiceInput } from "./voice/use-voice-input";
import { insertSpoken } from "./voice/voice-text";

type PendingVoiceSend = {
  steer: boolean;
  place: string;
  answerId: string | undefined;
  baseCompleted: number;
};

/** 尾音收尾后自动发送的超时兜底（略晚于 voice-input.ts 的 SLOW_MS=4000，确保慢态先取消） */
const VOICE_SEND_TIMEOUT_MS = 4_500;

function answerTargetKey(username: string, room: string) {
  return `superhive.answer-target.${username.toLocaleLowerCase()}.${room}`;
}

/** 存着的草稿里，各是要回答哪条提问 */
function storedAnswerTargets(username: string): (string | null)[] {
  const prefix = answerTargetKey(username, "");
  return Object.keys(localStorage)
    .filter((key) => key.startsWith(prefix))
    .map((key) => localStorage.getItem(key));
}

/**
 * 输入框：草稿（按房间自动保存）、@ 成员补全、方向键翻历史、附件队列、回答提问，以及发送。
 * 界面在 Composer 组件里
 */
export function useComposer({
  active = true,
  username,
  sessionId,
  currentRoomId,
  currentRoomName = currentRoomId,
  participants,
  messages,
  invocations,
  actionableApprovals,
  autoSaveDraft,
  sendShortcut,
  richComposer,
  currentLeadAgent,
  base,
  authToken,
  socketRef,
  pending,
  interceptCommand,
  onSent,
}: {
  /** 这块房间正显示着；藏起来时停下语音输入 */
  active?: boolean;
  username: string;
  currentRoomId: string;
  sessionId?: string | undefined;
  currentRoomName?: string;
  participants: Participant[];
  messages: ChatMessage[];
  invocations: ReadonlyMap<string, Invocation>;
  actionableApprovals?: ReadonlySet<string>;
  autoSaveDraft: boolean;
  sendShortcut: SendShortcut;
  richComposer: boolean;
  currentLeadAgent: string | undefined;
  base: string;
  authToken: string | undefined;
  socketRef: RefObject<WebSocket | undefined>;
  /** 先显示、等确认的消息：给了就按下发送马上排进列表，断线时也先收下，连上后重发 */
  pending?: PendingMessages;
  /** 发送前先问一下：插件认领了这条 /命令就返回 true，清空输入框但不发出去 */
  interceptCommand?: (content: string) => boolean;
  /** 发出了一条消息（交给 Server 之后） */
  onSent?: () => void;
}) {
  // 引用回复的原消息：草稿里还留着它的引用块时，发送带上 quotedMessageId
  const [quoting, setQuoting] = useState<{ messageId: string; seq: number; roomId: string }>();
  const [draft, setDraftState] = useState(() => {
    const storedUsername = localStorage.getItem(storedUsernameKey) ?? "";
    return storedUsername && storedBoolean(storedAutoSaveDraftKey, true)
      ? (localStorage.getItem(draftStorageKey(storedUsername, initialRoomId())) ?? "")
      : "";
  });
  const [pendingVoiceSend, setPendingVoiceSend] = useState<PendingVoiceSend>();
  const [voiceSendReady, setVoiceSendReady] = useState<PendingVoiceSend>();
  const pendingVoiceSendRef = useRef<PendingVoiceSend>(undefined);
  const setVoiceSend = useCallback((next: PendingVoiceSend | undefined) => {
    pendingVoiceSendRef.current = next;
    setPendingVoiceSend(next);
    if (!next) setVoiceSendReady(undefined);
  }, []);
  const cancelPendingVoiceSend = useCallback(() => {
    if (!pendingVoiceSendRef.current) return;
    setVoiceSend(undefined);
  }, [setVoiceSend]);
  const onlineRef = useRef(true);
  const setConnectionOnline = useCallback(
    (online: boolean) => {
      onlineRef.current = online;
      if (!online) cancelPendingVoiceSend();
    },
    [cancelPendingVoiceSend],
  );
  const insertingVoiceRef = useRef(false);
  const setDraft = useCallback(
    (next: SetStateAction<string>) => {
      if (!insertingVoiceRef.current) cancelPendingVoiceSend();
      setDraftState(next);
    },
    [cancelPendingVoiceSend],
  );
  // 只保存目标 ID，回答是否有效要看当前房间的最新状态。恢复草稿时不能丢掉回答关系。
  const [answerId, setAnswerId] = useState(() => {
    const storedUsername = localStorage.getItem(storedUsernameKey);
    return draft && storedUsername
      ? (localStorage.getItem(answerTargetKey(storedUsername, initialRoomId())) ?? undefined)
      : undefined;
  });
  const question = answerId
    ? messages.find(
        (m) => m.id === answerId && m.roomId === currentRoomId && m.sessionId === sessionId,
      )
    : undefined;
  const answering =
    question?.kind === "question" &&
    !question.deletedAt &&
    !question.withdrawn &&
    (question.approval
      ? question.approval.ask === "text" && actionableApprovals?.has(question.id)
      : waitingInvocationForQuestion(question, invocations.values()))
      ? question
      : undefined;
  // 不自动改成普通发言。用户需要明确解除回答关系，才能把保留的文字发到房间。
  const answerNotice =
    answerId && !answering
      ? question?.withdrawn || question?.deletedAt
        ? t("提问已收回，未发送")
        : t("提问不可用，未发送")
      : undefined;
  const [mentionContext, setMentionContext] = useState<MentionContext>();
  const mentionContextRef = useRef<MentionContext>(undefined);
  mentionContextRef.current = mentionContext;
  const [activeMentionIndex, setActiveMentionIndexState] = useState(0);
  const [mentionRevealTick, setMentionRevealTick] = useState(0);
  const setActiveMentionIndex = useCallback((next: SetStateAction<number>, reveal = true) => {
    setActiveMentionIndexState(next);
    if (reveal) setMentionRevealTick((tick) => tick + 1);
  }, []);
  const composingRef = useRef(false);
  const quoteForMain = useRef<ChatMessage | undefined>(undefined);
  const draftRoom = sessionReadKey(currentRoomId, sessionId);
  const [draftContext, setDraftContext] = useState(() => `${username}:${initialRoomId()}`);
  const references = useRef(
    new Map<string, { answerId: typeof answerId; quoting: typeof quoting }>(),
  );
  /** 纯文本模式下就是 textarea 本身；所见即所得模式下是编辑器给的同名方法 */
  const textareaRef = useRef<ComposerHandle | null>(null);
  /** 输入框：预览 Markdown 效果、展开成大输入框 */
  const [composerPreview, setComposerPreview] = useState(false);
  const [composerExpanded, setComposerExpanded] = useState(false);
  /** 打开或刷新页面后，输入框出现时自动聚焦一次（触屏不聚焦，免得一进来就弹出键盘） */
  const composerAutoFocused = useRef(false);
  const attachComposer = useCallback((element: ComposerHandle | null) => {
    textareaRef.current = element;
    if (!element || composerAutoFocused.current) return;
    composerAutoFocused.current = true;
    if (isFingerTyping()) return;
    window.requestAnimationFrame(() => {
      // 已经有别的地方拿到焦点（弹窗、搜索框）就不抢
      const active = document.activeElement;
      if (active && active !== document.body) return;
      // 所见即所得编辑器加载完会顶替先挂上的纯文本输入框，聚焦当下的那个
      textareaRef.current?.focus({ preventScroll: true });
    });
  }, []);
  const browsingHistoryRef = useRef<string | undefined>(undefined);
  const highlightRef = useRef<HTMLDivElement>(null);
  const attachmentQueue = useAttachmentQueue({
    base,
    token: authToken,
    roomId: currentRoomId,
    sessionId,
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [attachmentNotice, setAttachmentNotice] = useState<string>();
  const [dragActive, setDragActive] = useState(false);
  function addAttachments(files: File[], extraNotice?: string) {
    if (files.length === 0) {
      if (extraNotice) setAttachmentNotice(extraNotice);
      return;
    }
    setAttachmentNotice(attachmentQueue.add(files) ?? extraNotice);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }
  /**
   * 附件按钮：桌面端用系统选文件窗口，默认打开房间绑定的工作区；
   * 浏览器（或老版本桌面端）照旧用 <input type=file>，浏览器不能指定起始目录。
   */
  function openFilePicker() {
    const files = desktopBridge()?.files;
    if (!files) {
      fileInputRef.current?.click();
      return;
    }
    files
      .pick({ roomId: currentRoomId, multiple: true })
      .then((result) => {
        if (result.canceled) return;
        const { files: picked, notice } = pickedToFiles(result.files);
        addAttachments(picked, notice);
      })
      // 桌面端这条路走不通（比如来源校验没过）：退回网页自己的选文件
      .catch(() => fileInputRef.current?.click());
  }
  /** 语音输入：定下来的话放到光标处，可直接发送也可停麦后再编辑 */
  const voice = useVoiceInput({
    token: authToken,
    place: `${username}:${draftRoom}`,
    active,
    hotwords: () => ({
      names: [currentRoomName, ...participants.map((participant) => participant.username)],
      messages: messages.slice(-60).map((message) => message.content),
    }),
    insert: (text) => {
      const target = textareaRef.current;
      if (target?.insertSpoken) {
        insertingVoiceRef.current = true;
        try {
          return target.insertSpoken(text);
        } finally {
          insertingVoiceRef.current = false;
        }
      }
      // 编辑器正在换（刚加载完、切换样式）：等它出来再放
      if (!(target instanceof HTMLTextAreaElement) || composingRef.current) return false;
      const { value, selectionStart, selectionEnd } = target;
      // 没点过输入框时光标停在最前面：接在草稿末尾
      const untouched = document.activeElement !== target && selectionEnd === 0;
      const next = untouched
        ? insertSpoken(value, value.length, value.length, text)
        : insertSpoken(value, selectionStart, selectionEnd, text);
      // 马上画出来：紧接着的下一句要按新草稿和新光标来插
      insertingVoiceRef.current = true;
      try {
        flushSync(() => setDraftState(next.value));
      } finally {
        insertingVoiceRef.current = false;
      }
      target.setSelectionRange(next.cursor, next.cursor);
      return true;
    },
  });
  /** 点了麦克风或状态条上的按钮以后：光标回到输入框，回车、Esc 就能结束；手机上不主动弹键盘 */
  function focusAfterVoice() {
    // 可能就是在按钮上按的回车：没松手前的连发都不算
    muteUntilReleased("Enter", "Escape");
    if (!isFingerTyping()) textareaRef.current?.focus({ preventScroll: true });
  }
  const recentMentions = useMemo(
    () => recentMentionOrder(messages, username),
    [messages, username],
  );
  const mentionSuggestions = useMemo(
    () =>
      mentionContext
        ? filterMentionParticipants(
            participants,
            mentionContext.query,
            username,
            undefined,
            recentMentions,
            mentionContext.attached,
          )
        : [],
    [mentionContext, participants, username, recentMentions],
  );
  // 点输入框和面板以外的地方就收起面板
  useEffect(() => {
    if (!mentionContext) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest(".mention-menu, .composer-box")) return;
      setMentionContext(undefined);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [mentionContext]);
  const activeMentionId = mentionSuggestions[activeMentionIndex]?.id;
  const activeMentionIdRef = useRef(activeMentionId);
  activeMentionIdRef.current = activeMentionId;
  // 仅在打开、过滤或键盘 ↑↓ 切换时滚动候选列表；鼠标悬停只改高亮、不触发滚动
  useEffect(() => {
    if (!activeMentionIdRef.current || mentionRevealTick === 0) return;
    document
      .getElementById(`mention-option-${activeMentionIdRef.current}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [mentionRevealTick]);

  // 引用和待答关系随草稿一起切换。恢复的那一帧仍是旧草稿，不能写进目标会话。
  useLayoutEffect(() => {
    const next = `${username}:${draftRoom}`;
    if (draftContext === next) return;
    setVoiceSend(undefined);
    if (autoSaveDraft && (quoting || answerId))
      references.current.set(draftContext, { answerId, quoting });
    else references.current.delete(draftContext);
    const saved = autoSaveDraft ? references.current.get(next) : undefined;
    setDraftContext(next);
    browsingHistoryRef.current = undefined;
    const restored =
      username && autoSaveDraft
        ? (localStorage.getItem(draftStorageKey(username, draftRoom)) ?? "")
        : "";
    const source = quoteForMain.current;
    quoteForMain.current = undefined;
    if (source && !sessionId && source.roomId === currentRoomId) {
      const block = buildQuoteBlock({
        seq: source.seq,
        senderName: source.senderName,
        content: source.content,
      });
      setDraftState(insertQuote(restored, block).value);
      setQuoting({ messageId: source.id, seq: source.seq, roomId: source.roomId });
      window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
    } else {
      setDraftState(restored);
      setQuoting(saved?.quoting);
    }
    setMentionContext(undefined);
    setAttachmentNotice(undefined);
    setComposerPreview(false);
    setComposerExpanded(false);
    setAnswerId(
      restored
        ? (localStorage.getItem(answerTargetKey(username, draftRoom)) ?? undefined)
        : saved?.answerId,
    );
  }, [
    draftContext,
    draftRoom,
    username,
    autoSaveDraft,
    answerId,
    quoting,
    sessionId,
    currentRoomId,
    setVoiceSend,
  ]);

  useEffect(() => {
    if (!username || draftContext !== `${username}:${draftRoom}`) return;
    const targetKey = answerTargetKey(username, draftRoom);
    if (!autoSaveDraft) {
      localStorage.removeItem(targetKey);
      return;
    }
    const key = draftStorageKey(username, draftRoom);
    // 方向键翻到的旧消息没改过就不算草稿，刷新后不该留在输入框里
    if (draft && draft !== browsingHistoryRef.current) {
      if (answerId) localStorage.setItem(targetKey, answerId);
      else localStorage.removeItem(targetKey);
      localStorage.setItem(key, draft);
    } else {
      localStorage.removeItem(key);
      localStorage.removeItem(targetKey);
    }
  }, [autoSaveDraft, draftContext, draftRoom, draft, username, answerId]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!(textarea instanceof HTMLTextAreaElement)) return;
    resizeComposer(textarea, composerExpanded);
    if (highlightRef.current) highlightRef.current.scrollTop = textarea.scrollTop;
  }, [draft, username, composerExpanded, composerPreview, richComposer]);
  // 窗口大小变了，输入框的最高高度跟着变
  useEffect(() => {
    const onResize = () => {
      const textarea = textareaRef.current;
      if (textarea instanceof HTMLTextAreaElement) resizeComposer(textarea, composerExpanded);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [composerExpanded]);

  const draftTooLong = draft.trim().length > MAX_MESSAGE_LENGTH;

  // 有附件在上传或上传失败时不能发：失败的要先重试或移除，避免悄悄丢掉
  const attachmentsBlocking = attachmentQueue.uploading || attachmentQueue.failed;
  // 草稿里 @ 到的、正在这个房间执行任务、支持引导的 Agent：可以直接「引导」
  const steerTargets = (() => {
    if (answerId) return [];
    const named = new Set(
      [...draft.matchAll(/@([\p{L}\p{N}_.-]+)/gu)].map((match) => match[1]!.toLocaleLowerCase()),
    );
    if (named.size === 0) return [];
    const running = new Set(
      [...invocations.values()]
        .filter((item) => item.status === "running" && item.roomId === currentRoomId)
        .map((item) => item.agentId),
    );
    return participants
      .filter(
        (participant) =>
          participant.type === "agent" &&
          named.has(participant.username.toLocaleLowerCase()) &&
          running.has(participant.id) &&
          STEERABLE_PROVIDERS.has(participant.provider ?? ""),
      )
      .map((participant) => participant.username);
  })();
  const canSendWithVoiceText = !answerNotice && !draftTooLong && !attachmentsBlocking;
  const canSend =
    canSendWithVoiceText &&
    (Boolean(draft.trim()) || (!answerId && attachmentQueue.readyIds.length > 0));

  const canDeliverVoice = () =>
    onlineRef.current &&
    (socketRef.current ? socketRef.current.readyState === WebSocket.OPEN : Boolean(pending));

  const canTriggerVoiceSend = (steer = false) => {
    if (pendingVoiceSendRef.current) return false;
    if (!canSendWithVoiceText || (answerId && steer)) return false;
    const state = voice.getState();
    if (state.phase === "finishing" && state.slow) return canSend && canDeliverVoice();
    if (!canSend && !voice.getHasPendingText()) return false;
    if (
      !voice.hasTrailing &&
      !answerId &&
      attachmentQueue.readyIds.length === 0 &&
      !steer &&
      Boolean(interceptCommand) &&
      draft.trim().startsWith("/")
    ) {
      return true;
    }
    return canDeliverVoice();
  };

  function deliverMessage(steer = false): boolean {
    if (!canSend || (answerId && steer)) return false;
    const content = draft.trim();
    const socket = socketRef.current;
    const attachmentIds = attachmentQueue.readyIds;
    // 带附件的不算命令；插件命令不经过 Server，断线时也能用
    if (!answerId && attachmentIds.length === 0 && !steer && interceptCommand?.(content)) {
      setDraftState("");
      setComposerPreview(false);
      setComposerExpanded(false);
      setMentionContext(undefined);
      return true;
    }
    if (!pending && socket?.readyState !== WebSocket.OPEN) return false;
    // 回答提问时带上回复关系：服务端据此把答案交回提问的 Agent，不必再 @ 它
    const quoted =
      quoting && quoting.roomId === currentRoomId && draftQuotes(content, quoting.seq)
        ? quoting
        : undefined;
    const payload: PendingPayload = {
      type: "message.send",
      ...(sessionId ? { sessionId } : {}),
      clientMessageId: createClientMessageId(),
      content,
      ...(attachmentIds.length ? { attachmentIds } : {}),
      ...(answering ? { replyToMessageId: answering.id } : {}),
      ...(quoted ? { quotedMessageId: quoted.messageId } : {}),
      ...(steer ? { steer: true as const } : {}),
    };
    if (pending)
      pending.send({
        clientMessageId: payload.clientMessageId,
        roomId: currentRoomId,
        payload,
        attachments: attachmentQueue.readyAttachments,
        ...(answering ? { answering } : {}),
        ...(quoted ? { quoting: quoted } : {}),
      });
    else socket?.send(JSON.stringify(payload));
    attachmentQueue.clear();
    setAttachmentNotice(undefined);
    setDraftState("");
    setComposerPreview(false);
    // 发完长内容自动收回，免得输入框一直占着半屏
    setComposerExpanded(false);
    setMentionContext(undefined);
    setAnswerId(undefined);
    setQuoting(undefined);
    onSent?.();
    return true;
  }

  function sendMessage(steer = false) {
    if (pendingVoiceSendRef.current) return;
    if (voice.active) {
      const state = voice.getState();
      // 收尾超时卡住时，草稿里已有可发内容就放弃卡住的尾音并立刻发出
      if (state.phase === "finishing" && state.slow) {
        if (!canSend || (answerId && steer) || !canDeliverVoice()) return;
        voice.abandon();
        deliverMessage(steer);
        return;
      }
      // 文本已落入草稿且无识别中尾音：立即停麦并发送，同时阻断迟到回调串入新草稿
      if (!voice.hasTrailing) {
        if (!canSend || (answerId && steer)) return;
        if (!canDeliverVoice()) {
          const content = draft.trim();
          if (
            !answerId &&
            attachmentQueue.readyIds.length === 0 &&
            !steer &&
            interceptCommand?.(content)
          ) {
            voice.cancel();
            setDraftState("");
            setComposerPreview(false);
            setComposerExpanded(false);
            setMentionContext(undefined);
          }
          return;
        }
        voice.cancel();
        deliverMessage(steer);
        return;
      }
      // 存在识别中尾音或正在 finish() 收尾：立即关麦，待尾音并入草稿后自动发出
      if (!canTriggerVoiceSend(steer)) return;
      setVoiceSend({
        steer,
        place: `${username}:${draftRoom}`,
        answerId,
        baseCompleted: voice.completed,
      });
      if (state.phase === "listening") voice.finish();
      return;
    }
    deliverMessage(steer);
  }

  // 组件失活、提问失效/更换、超长或附件阻塞时立即取消待发，绝不误发
  useLayoutEffect(() => {
    if (!active) setVoiceSend(undefined);
  }, [active, setVoiceSend]);

  useLayoutEffect(() => {
    const request = pendingVoiceSendRef.current;
    if (!request) return;
    if (
      composerPreview ||
      request.answerId !== answerId ||
      (request.answerId !== undefined &&
        (answering?.id !== request.answerId || Boolean(answerNotice))) ||
      !canSendWithVoiceText
    ) {
      setVoiceSend(undefined);
    }
  }, [composerPreview, answerId, answering, answerNotice, canSendWithVoiceText, setVoiceSend]);

  // 等待尾音自动发送期间，无论焦点在哪，按 Esc 都立即取消待发
  useEffect(() => {
    if (!pendingVoiceSend) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || mentionContextRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      muteUntilReleased("Escape");
      cancelPendingVoiceSend();
      if (voice.active) voice.escape();
      if (!isFingerTyping()) textareaRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pendingVoiceSend, cancelPendingVoiceSend, voice]);

  // 仅在等待尾音自动发送期间订阅语音收尾完成或超时取消，平时不额外触发重画
  useEffect(() => {
    if (!pendingVoiceSend) return;
    const check = () => {
      const request = pendingVoiceSendRef.current;
      if (!request || request !== pendingVoiceSend) return;
      const state = voice.getState();
      if (state.phase === "finishing") {
        if (state.slow) setVoiceSend(undefined);
        return;
      }
      if (state.phase === "listening") return;
      if (
        voice.completed > request.baseCompleted &&
        !(state.phase === "notice" && state.notice === "failed")
      ) {
        setVoiceSendReady(request);
      } else {
        setVoiceSend(undefined);
      }
    };
    check();
    const unsubscribe = voice.subscribe(check);
    const timeout = window.setTimeout(() => {
      if (pendingVoiceSendRef.current === pendingVoiceSend) setVoiceSend(undefined);
    }, VOICE_SEND_TIMEOUT_MS);
    return () => {
      unsubscribe();
      window.clearTimeout(timeout);
    };
  }, [pendingVoiceSend, voice, setVoiceSend]);

  const deliverRef = useRef({
    active,
    place: `${username}:${draftRoom}`,
    answerId,
    answering,
    answerNotice,
    canSend,
    canDeliverVoice,
    deliverMessage,
  });
  deliverRef.current = {
    active,
    place: `${username}:${draftRoom}`,
    answerId,
    answering,
    answerNotice,
    canSend,
    canDeliverVoice,
    deliverMessage,
  };

  useEffect(() => {
    if (!voiceSendReady) return;
    const request = pendingVoiceSendRef.current;
    if (!request || request !== voiceSendReady) {
      setVoiceSendReady(undefined);
      return;
    }
    setVoiceSend(undefined);
    const current = deliverRef.current;
    if (
      !current.active ||
      request.place !== current.place ||
      request.answerId !== current.answerId ||
      (request.answerId !== undefined &&
        (current.answering?.id !== request.answerId || Boolean(current.answerNotice))) ||
      !current.canDeliverVoice() ||
      !current.canSend ||
      (current.answerId && request.steer)
    ) {
      return;
    }
    if (current.deliverMessage(request.steer) && voice.getState().phase === "notice") {
      voice.cancel();
    }
  }, [voiceSendReady, setVoiceSend, voice]);

  /**
   * 没发出去的消息放回输入框改一改：正文接在现有草稿前面，附件、引用和回答关系一并还原。
   * 引用和回答只能各有一个：输入框里已经有别的就保留现有的
   */
  function restorePending(clientMessageId: string) {
    const item = pending?.take(clientMessageId);
    if (!item) return;
    const content = item.payload.content;
    setDraft((current) => (current.trim() ? `${content}\n\n${current}` : content));
    if (item.attachments.length) attachmentQueue.restore(item.attachments);
    if (item.quoting) setQuoting((current) => current ?? item.quoting);
    if (item.answering) setAnswerId((current) => current ?? item.answering?.id);
    browsingHistoryRef.current = undefined;
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(content.length, content.length);
    });
  }

  /** 各会话没发出去的回答（草稿、发送失败的）是回哪几条提问：原消息要留着，切回去才能接着发 */
  function answerTargets(): Set<string | null | undefined> {
    return new Set([
      answerId,
      ...[...references.current.values()].map((saved) => saved.answerId),
      ...storedAnswerTargets(username),
      ...(pending?.visible.map((item) => item.answering?.id) ?? []),
    ]);
  }

  function answerQuestion(question: ChatMessage) {
    setAnswerId(question.id);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }

  /** 紧贴文字的 @（abc@）名字开头对不上任何在线成员就不弹，打邮箱时不打扰 */
  function visibleMention(context: MentionContext | undefined) {
    if (!context?.attached) return context;
    return filterMentionParticipants(participants, context.query, username, 1, [], true).length
      ? context
      : undefined;
  }

  function updateMentionContext(value: string, cursor: number | null) {
    const nextContext = visibleMention(findMentionContext(value, cursor ?? value.length));
    // 纯文本输入框：用背后排版一致的高亮层量出 @ 所在的横坐标，候选面板跟着它
    const anchorX = nextContext
      ? highlightOffsetX(highlightRef.current, nextContext.start)
      : undefined;
    setMentionContext(
      nextContext && anchorX !== undefined ? { ...nextContext, anchorX } : nextContext,
    );
    setActiveMentionIndex(0);
  }

  function showHistoryEntry(text: string) {
    browsingHistoryRef.current = text || undefined;
    setDraft(text);
    setMentionContext(undefined);
    window.requestAnimationFrame(() => {
      textareaRef.current?.setSelectionRange(text.length, text.length);
    });
  }

  /** 输入框的按键：发送、选 @ 成员、翻历史。返回 true 表示已处理，调用方阻止默认行为 */
  function handleComposerKey(event: KeyboardEvent, caret: ComposerKeyInfo): boolean {
    if (event.isComposing || event.keyCode === 229) return false;
    // @ 成员的候选开着时先归它
    const choosing = Boolean(
      mentionContext &&
      (event.key === "Escape" ||
        (mentionSuggestions[activeMentionIndex] && !event.metaKey && !event.ctrlKey)),
    );
    if (event.key === "Escape" && !choosing && (pendingVoiceSendRef.current || voice.active)) {
      if (event.repeat) return true;
      muteUntilReleased("Escape");
      cancelPendingVoiceSend();
      if (voice.active) voice.escape();
      return true;
    }
    if (event.key === "Enter" && !event.shiftKey && !choosing && voice.active) {
      if (event.repeat) return true;
      const isModifierSend = event.metaKey || event.ctrlKey;
      const isPlainSend = sendShortcut === "enter" && !caret.inCode;
      if (isModifierSend || isPlainSend) {
        muteUntilReleased("Enter");
        if (pendingVoiceSendRef.current) return true;
        if (canTriggerVoiceSend(false)) sendMessage(false);
        else voice.finish();
        return true;
      }
      // modifier-enter 模式下非代码块的普通 Enter：仍按原约定只收尾、不发送
      if (sendShortcut === "modifier-enter" && !caret.inCode) {
        muteUntilReleased("Enter");
        if (!pendingVoiceSendRef.current) voice.finish();
        return true;
      }
    }
    // 按住回车时的连发从来不算发送：头一下可能是给输入法、候选或别的按钮的
    const send = () => {
      if (!event.repeat) sendMessage();
      return true;
    };
    if (event.key === "Enter" && !event.shiftKey && (event.metaKey || event.ctrlKey)) return send();
    if (mentionContext && event.key === "ArrowDown") {
      setActiveMentionIndex((index) =>
        mentionSuggestions.length ? (index + 1) % mentionSuggestions.length : 0,
      );
      return true;
    }
    if (mentionContext && event.key === "ArrowUp") {
      setActiveMentionIndex((index) =>
        mentionSuggestions.length
          ? (index - 1 + mentionSuggestions.length) % mentionSuggestions.length
          : 0,
      );
      return true;
    }
    if (mentionContext && event.key === "Escape") {
      setMentionContext(undefined);
      return true;
    }
    if (
      mentionContext &&
      mentionSuggestions[activeMentionIndex] &&
      (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey))
    ) {
      chooseMention(mentionSuggestions[activeMentionIndex]);
      return true;
    }
    // 代码块里 Enter 是换行，要发送用组合键
    if (sendShortcut === "enter" && event.key === "Enter" && !event.shiftKey && !caret.inCode)
      return send();
    if (event.key === "Escape" && draft && draft === browsingHistoryRef.current) {
      showHistoryEntry("");
      return true;
    }
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      const next = stepComposerHistory({
        history: composerHistory(messages, username),
        draft,
        browsing: browsingHistoryRef.current,
        direction: event.key === "ArrowUp" ? "older" : "newer",
        selectionStart: caret.selectionStart,
        selectionEnd: caret.selectionEnd,
      });
      if (next !== undefined) {
        showHistoryEntry(next);
        return true;
      }
    }
    return false;
  }

  function chooseMention(participant: Participant) {
    if (!mentionContext) return;
    if (textareaRef.current?.applyMention) {
      textareaRef.current.applyMention(participant.username);
      setMentionContext(undefined);
      setActiveMentionIndex(0);
      return;
    }
    const next = applyMention(draft, mentionContext, participant.username);
    setDraft(next.value);
    setMentionContext(undefined);
    setActiveMentionIndex(0);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.cursor, next.cursor);
    });
  }

  /**
   * 引用回复：输入框开头放一块引用（换掉上次的引用块），原来写的字接在下面，光标落到末尾。
   * selection 是右键时选中的那段文字；mention 是要顺手 @ 的 Agent
   */
  function quoteMessage(
    message: ChatMessage,
    options: { selection?: string; mention?: string; excerpt?: string[] } = {},
  ) {
    const block = buildQuoteBlock({
      seq: message.seq,
      senderName: message.senderName,
      content: message.content,
      selection: options.selection,
      excerpt: options.excerpt,
    });
    const next = insertQuote(draft, block, options.mention);
    browsingHistoryRef.current = undefined;
    setDraft(next.value);
    setQuoting({ messageId: message.id, seq: message.seq, roomId: message.roomId });
    setMentionContext(undefined);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.cursor, next.cursor);
    });
  }

  function appendMention(usernameToMention: string) {
    // 已经 @ 过就不再重复追加，只把焦点放回输入框
    if (draftMentions(draft, usernameToMention)) {
      setMentionContext(undefined);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    const separator = draft && !draft.endsWith(" ") ? " " : "";
    const nextValue = `${draft}${separator}@${usernameToMention} `;
    setDraft(nextValue);
    setMentionContext(undefined);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextValue.length, nextValue.length);
    });
  }

  const composerPlaceholder = currentLeadAgent
    ? t("发消息到 #{0}，不 @ 时交给主 Agent {1}…", { 0: currentRoomName, 1: currentLeadAgent })
    : t("发消息到 #{0}，输入 @ 提及成员…", { 0: currentRoomName });

  return {
    answering,
    answerNotice,
    // 服务端在发送途中拒绝了迟到的回答，3D 里也能找回内容。仅在原会话提供入口。
    failedAnswer: pending?.visible.find(
      (item) => item.state === "failed" && item.answering && item.payload.sessionId === sessionId,
    ),
    answerTargets,
    cancelAnswer: () => {
      setAnswerId(undefined);
      textareaRef.current?.focus({ preventScroll: true });
    },
    quoting,
    quoteMessage,
    quoteInMain: (source: ChatMessage) => {
      quoteForMain.current = source;
    },
    /** 房间的主 Agent（不 @ 时消息交给它）：新邮件提醒的「交给 Agent」@ 它 */
    leadAgent: currentLeadAgent,
    draftRoom,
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
    voiceSending: Boolean(pendingVoiceSend),
    voiceSendingSteer: Boolean(pendingVoiceSend?.steer),
    cancelPendingVoiceSend,
    setConnectionOnline,
    sendMessage,
    voice,
    focusAfterVoice,
    restorePending,
    answerQuestion,
    visibleMention,
    updateMentionContext,
    handleComposerKey,
    chooseMention,
    appendMention,
    composerPlaceholder,
    shortPlaceholder: t("发消息到 #{0}…", { 0: currentRoomName }),
  };
}

export type ComposerState = ReturnType<typeof useComposer>;
