# 语音输入

输入框附件旁边的麦克风：点一下开始说，说完点「完成」、再点一次麦克风，或按 `Enter` / `Esc`。识别结果放进草稿的光标处，**不会自己发送**。

改这里时守住五条：

- **麦克风按钮没了、藏起来了就不能在录**。`Mic.close()` 在打开过程的任何一步都能马上停掉音轨，之后也不会再开；换房间、换子会话、输入框卸载、房间藏到后面都会 `cancel()`。`VoiceButton` 每半秒再看一次按钮还显示着没有，兜住别处样式把它藏了的情况。弹窗、面板盖在上面不算：可能正是边看边说，一分钟没人说话会自己停。
- **听出来的话没全进草稿就不能发送**。输入法组字时先等着，这期间一直是 `finishing`。
- **结束说话的那一下回车，松手前的连发都不算**，焦点移到哪里都一样（`held-keys.ts`）：不能接着把草稿发出去，也不能又打开麦克风。回车、Esc 各记各的。按住回车的连发在任何时候都不会发送，也不会点到输入栏里的按钮。
- **连点状态条上的按钮、麦克风，后面几下不能落到刚挪过来的按钮上**（`press-series.ts`）：3D 房间里选着工位时输入栏是收起的，点完会展开，原处可能换成「发送」。原来就在旁边的按钮照常能点。状态条在两种布局里也尽量待在同一高度。
- **点麦克风停下来以后，接着连点不能又录上**；刚打开就想停，马上点照样停。

录音和识别都在浏览器里做（Web Worker 里的 WebAssembly），声音不经过 Hive Server，也不发到任何地方。

## 识别引擎：TinyASR

- 来源：<https://github.com/dkaraush/tinyasr>，提交 `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`；模型同时发布在 <https://huggingface.co/TelegramMessenger/TinyASR>。
- 许可证：Apache-2.0，全文在 `apps/web/public/licenses/tinyasr.txt`，随网页一起发布。
- 人声检测用 Silero VAD（<https://github.com/snakers4/silero-vad>，MIT），和识别模型一起下载；版权声明和许可全文在 `apps/web/public/licenses/silero-vad.txt`。
- `tinyasr.wasm`：仓库里 `web/tinyasr.wasm` 原样复制，没有改动。SHA-256 `feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7`（`tinyasr.test.ts` 会核对）。
  官方另有一份 relaxed SIMD 版，实测只快约一成，旧一点的 Safari 用不了，没有收。
- 模型约 39 MB，不进仓库也不进安装包：第一次点麦克风时由 Hive Server 下载到数据目录的 `voice/`，核对 SHA-256 后发给网页，之后离线可用（`apps/server/src/voice-model.ts`）。

## 为什么只装一个中文模型

TinyASR 一次只能按一种语言识别，但中文模型同时听得懂英文。换成「中文、英文两个模型 + 先判断语种」反而听不了中英夹杂。用真人录音测的错误率（中文按字、英文按词，越低越好）：

| 录音                              | 中文模型 | 英文模型 |
| --------------------------------- | -------- | -------- |
| 中文对话（ASCEND，24 条）         | 12.3%    | 100%     |
| 中英夹杂对话（ASCEND，24 条）     | 18.8%    | 91.5%    |
| 中英夹杂技术课（台大，30 条）     | 17.2%    | 98.0%    |
| 英文朗读（LibriSpeech，30 条）    | 10.8%    | 9.5%     |
| 带口音的英文对话（ASCEND，24 条） | 34.9%    | 35.8%    |

夹在中文里的开发用语（README、PR 这类）最容易听错，所以把常用开发词、成员名和最近消息里反复出现的英文词当作热词交给识别（`voice-hotwords.ts`）。这些词也只在浏览器里用。

## 换版本

1. 换 `tinyasr.wasm`，更新上面和 `tinyasr.test.ts` 里的 SHA-256；接口版本变了要看官方 `include/tinyasr.h` 改 `tinyasr.ts`。
2. 换模型：改 `apps/server/src/voice-model.ts` 里的地址、大小和解压后的 SHA-256。文件名带着校验值，浏览器会自己取新的。
