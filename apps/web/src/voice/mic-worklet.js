/**
 * 录音线程：把麦克风的声音按设备自己的采样率取来，转成 16 kHz 单声道，每 40 毫秒交出去一段。
 * 不让 AudioContext 直接用 16 kHz：有的设备上那样取到的全是静音。
 *
 * 这个文件原样给浏览器的录音线程加载，不经过打包，所以是 JS、不能 import。
 */
/* global AudioWorkletProcessor, registerProcessor, sampleRate -- 录音线程自带的 */
const RATE = 16000;
const CHUNK = 640;

class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    /** 一个输出样本对应多少个输入样本 */
    this.ratio = sampleRate / RATE;
    /** 正在算的输出样本：累计的和、还差多少个输入样本 */
    this.sum = 0;
    this.need = this.ratio;
    this.out = new Float32Array(CHUNK);
    this.length = 0;
  }

  /** 降采样取这一段输入的平均（顺带滤掉高频）；设备采样率更低时就是重复最近的样本 */
  process(inputs) {
    const input = inputs[0][0];
    if (!input) return true;
    for (let i = 0; i < input.length; i += 1) {
      let left = 1;
      while (left >= this.need) {
        this.sum += input[i] * this.need;
        left -= this.need;
        this.emit(this.sum / this.ratio);
        this.sum = 0;
        this.need = this.ratio;
      }
      this.sum += input[i] * left;
      this.need -= left;
    }
    return true;
  }

  emit(sample) {
    this.out[this.length] = sample;
    this.length += 1;
    if (this.length < CHUNK) return;
    this.port.postMessage(this.out, [this.out.buffer]);
    this.out = new Float32Array(CHUNK);
    this.length = 0;
  }
}

registerProcessor("superhive-mic", MicProcessor);
