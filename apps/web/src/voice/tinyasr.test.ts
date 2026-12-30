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
    const license = path.join(import.meta.dirname, "../../public/licenses/tinyasr.txt");
    expect(existsSync(license) && readFileSync(license, "utf8")).toContain("Apache License");
  });

  it("接口版本对得上；模型不对时报出原因，不会崩", async () => {
    const recognizer = await Recognizer.create(wasm);
    expect(recognizer.version).toBe(10);
    expect(() => recognizer.load(new Uint8Array(2_000_000), new Uint8Array(10))).toThrow(/\w+/);
    // 没装模型就开始，也是报错
    expect(() => recognizer.start("zh-Hans", "PR , README")).toThrow();
  });
});
