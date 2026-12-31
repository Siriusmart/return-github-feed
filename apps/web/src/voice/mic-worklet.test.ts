import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Processor = { process(inputs: Float32Array[][]): boolean; port: unknown };

/** 录音线程里才有的几样东西用替身，跑真的那份文件 */
function resample(rate: number, input: Float32Array): Float32Array {
  const source = readFileSync(path.join(import.meta.dirname, "mic-worklet.js"), "utf8");
  const chunks: Float32Array[] = [];
  let Registered: (new () => Processor) | undefined;
  class AudioWorkletProcessor {
    port = { postMessage: (chunk: Float32Array) => chunks.push(chunk) };
  }
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", source)(
    AudioWorkletProcessor,
    (_name: string, processor: new () => Processor) => (Registered = processor),
    rate,
  );
  const node = new Registered!();
  for (let at = 0; at < input.length; at += 128)
    expect(node.process([[input.subarray(at, at + 128)]])).toBe(true);
  expect(node.process([[]])).toBe(true);
  expect(chunks.every((chunk) => chunk.length === 640)).toBe(true);
  return Float32Array.from(chunks.flatMap((chunk) => [...chunk]));
}

const tone = (rate: number, hertz: number) =>
  Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * hertz * i) / rate) * 0.5);
const peak = (samples: Float32Array) => Math.max(...samples.map(Math.abs));

describe("录音重采样到 16 kHz", () => {
  it.each([48_000, 44_100, 96_000, 16_000, 8_000])("%i Hz：时长、音量、音高不变", (rate) => {
    const output = resample(rate, tone(rate, 440));
    // 一秒的声音，最后不满 40 毫秒的一段还没交出来
    expect(output.length).toBeGreaterThanOrEqual(16_000 - 640);
    expect(output.length).toBeLessThanOrEqual(16_000);
    expect(peak(output)).toBeCloseTo(0.5, 1);
    let crossings = 0;
    for (let i = 1; i < output.length; i += 1)
      if (output[i - 1]! < 0 && output[i]! >= 0) crossings += 1;
    expect(crossings / (output.length / 16_000)).toBeCloseTo(440, -1);
  });

  it("16 kHz 装不下的高频被压低，不会变成杂音", () => {
    expect(peak(resample(48_000, tone(48_000, 15_000)))).toBeLessThan(0.2);
  });
});
