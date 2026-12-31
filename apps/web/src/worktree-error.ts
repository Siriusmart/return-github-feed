import { isServerTextKey, type WireServerText } from "@superhive/protocol";
import { serverString } from "./server-text";

// 渲染器会把不认识的嵌套文案替换为空串。任一层无法翻译时，保留完整的错误原文。
function canTranslate(text: WireServerText): boolean {
  return (
    isServerTextKey(text.key) &&
    Object.values(text.params ?? {}).every(
      (value) => typeof value !== "object" || (value !== null && canTranslate(value)),
    )
  );
}

export function worktreeErrorText(text: WireServerText | undefined, original?: string) {
  return text && canTranslate(text) ? serverString(text, original) : original;
}
