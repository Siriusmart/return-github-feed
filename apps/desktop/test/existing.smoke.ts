/**
 * 已经有 `hive start` 起的 Hive 在跑：桌面端直接连上它，不再起第二个；退出桌面端也不停它。
 */
import { _electron as electron, expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { desktopDir, serverAlive, smokeEnv } from "./flows.js";

const cli = path.join(desktopDir, ".stage/app/superhive/dist/cli.js");

test("connects to the Hive that hive start is already running", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-existing-"));
  const port = 18_500 + Math.floor(Math.random() * 90);
  const env = smokeEnv({ HIVE_NO_OPEN: "1" });
  execFileSync(
    process.execPath,
    [cli, "start", "--data-dir", dataDir, "--port", String(port), "--no-open"],
    {
      env,
      stdio: "ignore",
    },
  );
  try {
    expect(await serverAlive(port)).toBe(true);
    const launch = () =>
      electron.launch({
        args: [path.join(desktopDir, ".stage/app"), "--deny-permission-prompts"],
        // 首选端口故意给另一个：要按 server.json 找到 hive start 起的那个
        env: smokeEnv(
          {
            SUPERHIVE_DESKTOP_DATA_DIR: dataDir,
            SUPERHIVE_DESKTOP_PORT: String(port + 1),
          },
          env,
        ),
      });
    for (const block of [false, true]) {
      const app = await launch();
      const child = app.process();
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      try {
        await expect
          .poll(
            () => app.windows().some((win) => win.url().startsWith(`http://127.0.0.1:${port}/`)),
            { timeout: 60_000 },
          )
          .toBe(true);
        expect(await serverAlive(port + 1)).toBe(false);
        if (block) {
          // 故意让 Electron 关完窗口却不退出，验证兜底有明确日志、退出码不同。
          await app.evaluate(({ app }) => {
            app.once("will-quit", (event) => event.preventDefault());
          });
        }
        // Windows 上 child.kill 会直接杀掉进程。Mac 必须发真实信号，app.close() 复现不了重入问题。
        if (process.platform === "win32")
          await app.evaluate(({ app }) => app.quit()).catch(() => undefined);
        else child.kill("SIGTERM");
        await expect.poll(() => child.exitCode, { timeout: 12_000 }).toBe(block ? 1 : 0);
        const log = readFileSync(path.join(dataDir, "desktop-user-data", "quit.log"), "utf8");
        expect(log.includes("app.quit timeout")).toBe(block);
        expect(await serverAlive(port)).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
      }
    }
  } finally {
    execFileSync(process.execPath, [cli, "stop", "--data-dir", dataDir], { env, stdio: "ignore" });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
