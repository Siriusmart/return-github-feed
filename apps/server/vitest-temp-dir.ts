import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";

export default function setup(project: TestProject) {
  // 每轮测试共用一个独占目录。只给本项目的 worker 和子进程设置临时路径，
  // 即使用例中途失败、没执行到 app.close()，也由 Vitest 主进程统一收尾。
  const root = mkdtempSync(path.resolve(tmpdir(), "hive-server-tests-"));
  project.config.env = { ...project.config.env, TMPDIR: root, TMP: root, TEMP: root };
  return () => rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
