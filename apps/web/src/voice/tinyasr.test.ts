import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Recognizer } from "./tinyasr";

const wasm = readFileSync(path.join(import.meta.dirname, "tinyasr.wasm"));

describe("TinyASR", () => {
  it("wasm 是官方那一份，许可证随网页发布", () => {
    const sha256 = createHash("sha256").update(wasm).digest("hex");
    expect(sha256).toBe("feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7");
    expect(readFileSync(path.join(import.meta.dirname, "README.md"), "utf8")).toContain(sha256);
    const license = (name: string) => {
      const file = path.join(import.meta.dirname, "../../public/licenses", name);
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    };
    expect(license("tinyasr.txt")).toContain("Apache License");
    // 人声检测的模型是另一家的，MIT 要求带上版权声明和全文
    expect(license("silero-vad.txt")).toMatch(
      /MIT License[\s\S]*Copyright \(c\) 2020-present Silero Team[\s\S]*THE SOFTWARE IS PROVIDED "AS IS"/,
    );
  });

  it("接口版本对得上；模型不对时报出原因，不会崩", async () => {
    const recognizer = await Recognizer.create(wasm);
    expect(recognizer.version).toBe(10);
    expect(() => recognizer.load(new Uint8Array(2_000_000), new Uint8Array(10))).toThrow(/\w+/);
    // 没装模型就开始，也是报错
    expect(() => recognizer.start("zh-Hans", "PR , README")).toThrow();
  });
});
