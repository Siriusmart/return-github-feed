import { voiceModelStatusSchema, type VoiceModelStatus } from "@superhive/protocol";

/** 这个 Hive 没有语音输入（没启用，或是老版本） */
export class VoiceDisabledError extends Error {}

/** 识别模型的状态；start 时顺便让 Hive 开始下载 */
export async function voiceModel(
  base: string,
  token: string,
  start = false,
): Promise<VoiceModelStatus> {
  const response = await fetch(`${base}/api/voice/model`, {
    method: start ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 404) throw new VoiceDisabledError();
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return voiceModelStatusSchema.parse(await response.json());
}

export function voiceFileUrl(base: string, name: string): string {
  return `${base}/api/voice/files/${encodeURIComponent(name)}`;
}
