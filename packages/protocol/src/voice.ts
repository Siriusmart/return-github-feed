import { z } from "zod";

/**
 * 语音输入的识别模型：第一次用时由 Hive 从官方地址下载到数据目录，之后网页从 Hive 取，不再联网。
 * GET /api/voice/model 查状态，POST 开始下载（已经在下、已经有了都直接回当前状态）。
 */
export const voiceModelStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("missing"), total: z.number() }),
  z.object({ state: z.literal("downloading"), received: z.number(), total: z.number() }),
  z.object({
    state: z.literal("ready"),
    /** 识别模型、人声检测模型在 /api/voice/files/ 下的文件名：名字带内容校验值，可以一直缓存 */
    asr: z.string(),
    vad: z.string(),
  }),
  z.object({
    state: z.literal("failed"),
    /** network 连不上或中断；corrupt 下到的内容不对；disk 写不进数据目录 */
    reason: z.enum(["network", "corrupt", "disk"]),
    total: z.number(),
  }),
]);
export type VoiceModelStatus = z.infer<typeof voiceModelStatusSchema>;
