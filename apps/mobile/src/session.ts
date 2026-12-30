import * as SecureStore from "expo-secure-store";
import { savedSchema, type Session } from "./client";

const key = "superhive.mobile.session.v1";
export async function restore() {
  const raw = await SecureStore.getItemAsync(key);
  if (!raw) return null;
  try {
    const session = savedSchema.parse(JSON.parse(raw));
    if (Date.parse(session.expiresAt) > Date.now()) return session;
  } catch {
    /* 损坏或旧版记录不能继续使用。 */
  }
  await save(null);
  return null;
}
export async function save(value: Session | null) {
  if (!value) return SecureStore.deleteItemAsync(key);
  await SecureStore.setItemAsync(key, JSON.stringify(value), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}
