import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import type { AttachmentStore } from "./attachment-store.js";
import type { HiveDatabase } from "./database.js";

const memory = { databasePath: ":memory:", token: "test-token" };

describe("测试服务的临时目录", () => {
  let root: string;
  beforeEach(() => {
    // 只观察本用例新建的目录，不扫描系统临时目录或其它 worker 的文件。
    root = mkdtempSync(path.join(tmpdir(), "app-test-"));
    for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, root);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("并行实例各自回收非空目录，目录里的链接不会导致另一个实例的文件被删", async () => {
    const [first, second] = await Promise.all([buildApp(memory), buildApp(memory)]);
    const firstDir = first.getDecorator<AttachmentStore>("attachmentStore").directory;
    const secondDir = second.getDecorator<AttachmentStore>("attachmentStore").directory;
    const file = path.join(secondDir, "keep");
    try {
      try {
        writeFileSync(file, "second");
        symlinkSync(secondDir, path.join(firstDir, "link"), "junction");
      } finally {
        await first.close();
      }
      expect(existsSync(firstDir)).toBe(false);
      expect(readFileSync(file, "utf8")).toBe("second");
    } finally {
      await second.close();
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it.each(["attachmentsDir", "attachmentFilesDir"])(
    "保留显式传入的 %s，清理另一项的默认目录",
    async (key) => {
      const supplied = mkdtempSync(path.join(root, "hive-files-"));
      const file = path.join(supplied, "keep");
      writeFileSync(file, "user data");
      const app = await buildApp({ ...memory, [key]: supplied });
      await app.close();
      expect(readFileSync(file, "utf8")).toBe("user data");
      expect(readdirSync(root)).toEqual([path.basename(supplied)]);
    },
  );

  it("两个路径都显式指定时无需额外临时目录", async () => {
    const attachmentsDir = mkdtempSync(path.join(root, "hive-attachments-"));
    const attachmentFilesDir = mkdtempSync(path.join(root, "hive-files-"));
    const supplied = readdirSync(root);
    const app = await buildApp({ ...memory, attachmentsDir, attachmentFilesDir });
    try {
      expect(readdirSync(root)).toEqual(supplied);
    } finally {
      await app.close();
    }
    expect(readdirSync(root)).toEqual(supplied);
  });

  it("保留文件数据库和数据库旁边的附件、原名副本", async () => {
    const databasePath = path.join(root, "hive.sqlite");
    const files = ["attachments", "files"].map((dir) => {
      mkdirSync(path.join(root, dir));
      const file = path.join(root, dir, "keep");
      writeFileSync(file, "user data");
      return file;
    });
    const app = await buildApp({ databasePath, token: "test-token" });
    await app.close();
    expect(existsSync(databasePath)).toBe(true);
    for (const file of files) expect(readFileSync(file, "utf8")).toBe("user data");
  });

  it("创建附件库后启动失败也回收临时目录，保留原始错误", async () => {
    const failure = new Error("static dir unavailable");
    await expect(
      buildApp({
        ...memory,
        get staticDir(): string {
          expect(readdirSync(root).length).toBeGreaterThan(0);
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(readdirSync(root)).toEqual([]);
  });

  it("数据库关闭报错也会回收临时目录，保留原始错误", async () => {
    const app = await buildApp(memory);
    const database = app.getDecorator<HiveDatabase>("hiveDatabase");
    const close = database.close.bind(database);
    const failure = new Error("close failed");
    vi.spyOn(database, "close").mockImplementationOnce(() => {
      close();
      throw failure;
    });
    await expect(app.close()).rejects.toBe(failure);
    expect(readdirSync(root)).toEqual([]);
  });

  it("Vitest 用例中途失败也回收整轮目录，保留同级的其它测试目录", () => {
    const other = mkdtempSync(path.join(root, "hive-server-tests-"));
    writeFileSync(path.join(other, "keep"), "other run");
    const project = mkdtempSync(path.join(root, "project-"));
    // 用实际的 Server 配置跑一次，留下未清理的文件，再从外部核对退出后的状态。
    writeFileSync(
      path.join(project, "leak.test.js"),
      `
      import { mkdtempSync, writeFileSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      it("leak", () => {
        const dir = mkdtempSync(join(tmpdir(), "hive-files-"));
        writeFileSync(join(dir, "leftover"), "data");
        writeFileSync("worker-dir", tmpdir());
        throw new Error("intentional failure");
      });
    `,
    );
    const result = spawnSync(
      process.execPath,
      [
        createRequire(import.meta.url).resolve("vitest/vitest.mjs"),
        "run",
        "--globals",
        "--config",
        path.resolve(import.meta.dirname, "../vitest.config.ts"),
      ],
      { cwd: project, encoding: "utf8", windowsHide: true, timeout: 20_000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("intentional failure");
    const dir = readFileSync(path.join(project, "worker-dir"), "utf8");
    expect(path.dirname(dir)).toBe(root);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(path.join(other, "keep"), "utf8")).toBe("other run");
  }, 25_000);
});
