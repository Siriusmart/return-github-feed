import { useLayoutEffect, useRef, useState } from "react";
import { serverBase } from "../server-base";
import { openMic } from "./mic";
import { voiceFileUrl, voiceModel } from "./voice-api";
import { voiceEngine } from "./voice-engine";
import { voiceHotwords } from "./voice-hotwords";
import { VoiceInput, type VoiceNotice } from "./voice-input";

/** 这个地址、这个浏览器用不了麦克风的原因；能用时没有 */
export function voiceBlocked(): VoiceNotice | undefined {
  // 浏览器只给 https 和本机地址用麦克风：局域网里用 http 打开的不行
  if (!window.isSecureContext) return "insecure";
  if (
    !navigator.mediaDevices?.getUserMedia ||
    typeof AudioWorkletNode === "undefined" ||
    typeof WebAssembly === "undefined"
  )
    return "unsupported";
  return undefined;
}

/** 中文写成简体还是繁体，跟着浏览器的语言走；两种都同样听得懂英文 */
function voiceLanguage(): string {
  const chinese = navigator.languages?.find((language) => /^zh/i.test(language));
  return chinese && /hant|tw|hk|mo/i.test(chinese) ? "zh-Hant" : "zh-Hans";
}

/** 输入框的语音输入。模型和识别都用本机这个 Hive 的，看的是别人的房间时也一样 */
export function useVoiceInput(options: {
  token: string | undefined;
  /** 现在这份草稿是谁的、哪个房间的：换了就停下，话不会说到别的房间里去 */
  place: string;
  /** 这块房间正显示着：桌面端切到别人的房间时它只是藏起来，输入框还在，也要停下 */
  active: boolean;
  hotwords: () => { names: string[]; messages: string[] };
  insert: (text: string) => boolean;
}): VoiceInput {
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  const [voice] = useState(
    () =>
      new VoiceInput({
        blocked: voiceBlocked,
        model: (start) => voiceModel(serverBase(), latest.current.token ?? "", start),
        openMic,
        startEngine: ({ asr, vad }, handlers) => {
          const { names, messages } = latest.current.hotwords();
          return voiceEngine.start(
            {
              asr: voiceFileUrl(serverBase(), asr),
              vad: voiceFileUrl(serverBase(), vad),
              token: latest.current.token ?? "",
              lang: voiceLanguage(),
              hotwords: voiceHotwords(names, messages),
            },
            handlers,
          );
        },
        insert: (text) => latest.current.insert(text),
      }),
  );
  // 输入框自己没了（会话被归档、只能看了）由 Composer 停
  useLayoutEffect(() => () => voice.cancel(), [voice, options.place, options.active]);
  return voice;
}
