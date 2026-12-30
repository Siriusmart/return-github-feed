// 浏览器预览只存在内存中，刷新需重新配对。
import type { Session } from "./client";
export async function restore(): Promise<Session | null> {
  return null;
}
export async function save(value: Session | null) {
  void value;
}
