import {
  questionBodyText,
  renderServerText,
  type ChatMessage,
  type WireServerText,
} from "@superhive/protocol";
import { getLocale } from "./i18n";

/**
 * 服务端发来的文字按当前界面语言显示：服务端在中文字段旁边带一份结构化文案（见 protocol 的
 * server-text.ts），这里用它覆盖中文字段。键不认识（服务端比网页新）时保留原文。
 * 结构化字段本身保留，切换语言后再走一遍就能换成新语言。
 */
function isServerText(value: unknown): value is WireServerText {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { key?: unknown }).key === "string"
  );
}

export function serverString(text: unknown, fallback: string): string;
export function serverString(text: unknown, fallback?: string): string | undefined;
export function serverString(text: unknown, fallback?: string): string | undefined {
  return (isServerText(text) ? renderServerText(text, getLocale()) : undefined) ?? fallback;
}

/** 结构化字段 → 它覆盖的中文字段 */
const PAIRS: Array<[text: string, plain: string]> = [
  ["detailText", "detail"],
  ["progressText", "progress"],
  ["noteText", "note"],
  ["reasonText", "reason"],
];

/** 深度遍历服务端返回的数据（REST 响应、WebSocket 事件），把带结构化文案的字段换成当前语言；无变化时复用原引用以减少大快照 GC */
export function localizeServerPayload<T>(value: T): T {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const item: unknown = value[index];
      const next = typeof item === "object" && item !== null ? localizeServerPayload(item) : item;
      if (next !== item) {
        copy ??= value.slice();
        copy[index] = next;
      }
    }
    return (copy ?? value) as T;
  }
  if (typeof value !== "object" || value === null) return value;
  const source = value as Record<string, unknown>;
  let result: Record<string, unknown> | undefined;
  const write = (key: string, nextValue: unknown) => {
    if (nextValue === (result ?? source)[key]) return;
    result ??= { ...source };
    result[key] = nextValue;
  };
  for (const [key, item] of Object.entries(source)) {
    if (typeof item === "object" && item !== null) {
      write(key, localizeServerPayload(item));
    }
  }
  for (const [textKey, plainKey] of PAIRS) {
    if (typeof source[plainKey] === "string" && isServerText(source[textKey])) {
      write(plainKey, serverString(source[textKey], source[plainKey]));
    }
  }
  // 消息（content）、HTTP 错误体（error）、WebSocket error 事件（message）共用 text 字段
  if (isServerText(source.text)) {
    for (const plainKey of ["content", "error", "message"]) {
      if (typeof source[plainKey] === "string") {
        write(plainKey, serverString(source.text, source[plainKey]));
      }
    }
  }
  // 权限申请的两个选项是服务端定的，按选项键（A 允许 / B 拒绝）换成当前语言；执行中提问（ask）的选项是 Agent 给的，照原样
  const currentQuestion = (result ?? source).question;
  if (isPermissionApproval(source.approval) && isQuestionWithOptions(currentQuestion)) {
    let changed = false;
    const options = currentQuestion.options.map((option) => {
      const key = APPROVAL_OPTIONS[option.key];
      if (!key) return option;
      const label = serverString({ key }, option.label);
      if (label === option.label) return option;
      changed = true;
      return { ...option, label };
    });
    if (changed) write("question", { ...currentQuestion, options });
  }
  return (result ?? value) as T;
}

const APPROVAL_OPTIONS: Record<string, string> = { A: "approval.allow", B: "approval.deny" };

function isPermissionApproval(value: unknown): boolean {
  return typeof value === "object" && value !== null && !(value as { ask?: unknown }).ask;
}

function isQuestionWithOptions(
  value: unknown,
): value is { options: Array<{ key: string; label: string }> } {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { options?: unknown }).options)
  );
}

/**
 * 气泡里显示的正文：带选项卡片的提问只留问题本身（选项和作答提示由卡片显示），其余照旧。
 * 收回了的自由回答提问也去掉「回复这条消息即可把答案交给…」的提示：已经不能这么答了。
 * 只改显示；复制、导出、引用仍用 message.content 的完整原文。
 */
export function messageBodyContent(message: ChatMessage): string {
  const withdrawn = message.kind === "question" && Boolean(message.withdrawn);
  if (!message.question?.options.length && !withdrawn) return message.content;
  return serverString(questionBodyText(message.text), message.content);
}

/** 失败响应的说明：优先用结构化文案 */
export function serverError(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { error, text } = body as { error?: unknown; text?: unknown };
  return typeof error === "string" ? serverString(text, error) : undefined;
}
