/** 冒烟测试里开发版和打包版共用的操作步骤 */
import { expect, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const shotDir = path.join(desktopDir, "screenshots");

/** 剥离外层继承的 HIVE_TRUST_LOOPBACK 等变量，确保冒烟测试跑默认本机鉴权 */
export function smokeEnv(
  extra: Record<string, string | undefined> = {},
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const merged: Record<string, string | undefined> = { ...base };
  delete merged.HIVE_TRUST_LOOPBACK;
  Object.assign(merged, extra);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/** 全新的数据目录：过登录页、跳过新用户引导和界面导览，进到房间 */
export async function enterRoom(page: Page, username = "smoke"): Promise<void> {
  const name = page.getByRole("textbox", { name: /你的用户名|Your username/ });
  const header = page.locator("header.chat-header");
  await expect(name.or(header)).toBeVisible({ timeout: 30_000 });
  // 界面导览（apps/web/src/tour.ts）每人自动出一次，圈亮时页面别处点不动：先在这台设备上记成看过
  await page.evaluate(() => localStorage.setItem("superhive.tour.main-v2", "done"));
  if (await name.isVisible()) {
    // 页面刚渲染完时输入可能被重置，确认值留住了再提交
    await expect(async () => {
      await name.fill(username);
      await expect(name).toHaveValue(username, { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    // 首次打开时加载画面移除会切换键盘焦点，回车可能发到别处。直接点表单的提交按钮。
    await page.locator(".login-submit").click();
  }
  await expect(header).toBeVisible({ timeout: 30_000 });
  const skip = page.getByRole("button", { name: /跳过，以后再说|Skip for now/ });
  if (await skip.isVisible({ timeout: 3_000 }).catch(() => false)) await skip.click();
  // 记成看过之前导览已经出来了：按 Esc 收起
  const tour = page.locator(".driver-popover.hive-tour");
  if (await tour.isVisible().catch(() => false)) await page.keyboard.press("Escape");
}

/** 从顶栏打开终端、执行一条命令、确认输出，再关掉标签（结束 shell） */
export async function runTerminalCommand(page: Page, screenshot?: string): Promise<void> {
  await page.getByRole("button", { name: /^(终端|Terminal)$/ }).click();
  const panel = page.locator(".terminal-panel");
  await expect(panel).toBeVisible();
  await expect(page.locator(".terminal-tab")).toHaveCount(1, { timeout: 15_000 });
  await page.locator(".terminal-panel .xterm").click();
  await page.keyboard.type("echo superhive-smoke-$((40+2))");
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-panel .xterm-rows")).toContainText("superhive-smoke-42", {
    timeout: 20_000,
  });
  // 中文走放大过的系统 CJK 字体（填满两个单元格，不出现字间空隙），macOS 上 PingFang 一定在
  if (process.platform === "darwin") {
    const loaded = await page.evaluate(() => {
      const faces: FontFace[] = [];
      document.fonts.forEach((face) => faces.push(face));
      return faces
        .filter((face) => face.family.replace(/"/g, "") === "SuperHive Terminal CJK")
        .map((face) => `${face.weight}:${face.status}`);
    });
    expect(loaded).toContain("400:loaded");
  }
  if (screenshot) await page.screenshot({ path: path.join(shotDir, screenshot) });
  await page.getByRole("button", { name: /关闭这个终端|Close this terminal/ }).click();
  await expect(panel).toBeHidden();
}

export async function ownerFetch(
  page: Page,
  url: string,
  init?: { method: string; body?: unknown },
) {
  return page.evaluate(
    async ({ url, init }) => {
      // 和网页一样：本机会话发一个房主口令，管理本机 Agent 时带上
      const session = (await (await fetch("/api/local/session")).json()) as { ownerToken?: string };
      const response = await fetch(url, {
        ...(init ? { method: init.method } : {}),
        ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
        headers: {
          ...(init?.body ? { "content-type": "application/json" } : {}),
          "x-hive-owner": session.ownerToken ?? "",
        },
      });
      return {
        status: response.status,
        body: response.status === 204 ? null : ((await response.json()) as unknown),
      };
    },
    { url, init },
  );
}

/** 本机 Agent 现在的状态（running、stopped…），没有这个 Agent 时是 undefined */
export async function localAgentStatus(page: Page, name: string): Promise<string | undefined> {
  const { body } = await ownerFetch(page, "/api/local/agents");
  return (body as { agents: Array<{ name: string; status: string }> }).agents.find(
    (agent) => agent.name === name,
  )?.status;
}

/** 在本机接入一个 Agent，确认它跑起来、在成员列表上线，并且进程是桌面端自己（--superhive-cli） */
export async function launchLocalAgent(page: Page, name = "smoke-agent"): Promise<void> {
  const created = await ownerFetch(page, "/api/local/agents", {
    method: "POST",
    body: { provider: "claude", name, access: "read-only" },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await expect.poll(() => localAgentStatus(page, name), { timeout: 60_000 }).toBe("running");
  await expect(page.locator(".side-panel, aside").getByText(name).first()).toBeVisible({
    timeout: 60_000,
  });
  if (process.platform !== "win32") {
    const processes = execFileSync("ps", ["-axo", "command"], { encoding: "utf8" });
    const line = processes
      .split("\n")
      .find((cmd) => cmd.includes("--superhive-cli") && cmd.includes(name));
    expect(line, "agent process").toBeTruthy();
    expect(line).toContain("join");
  }
}

/**
 * 新建本机 Agent 时工作目录的默认值（网页取 /api/local/directories 的 defaults.launch 填进表单）是主目录：
 * 桌面端自己的 cwd 是安装目录或 /，不能拿来当默认值。
 */
export async function expectDefaultCwdIsHome(page: Page): Promise<void> {
  const home = realpathSync(os.homedir());
  const { status, body } = await ownerFetch(page, "/api/local/directories");
  expect(status, JSON.stringify(body)).toBe(200);
  const listing = body as { path: string; defaults: { launch: string; home: string } };
  expect(listing.defaults.launch).toBe(home);
  expect(listing.defaults.home).toBe(home);
  expect(listing.path).toBe(home);
}

export async function serverAlive(port: number): Promise<boolean> {
  return fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) }).then(
    () => true,
    () => false,
  );
}

/**
 * 退出时问的「退出后 Hive 会停止」（网页里的弹窗，跟界面语言走）。本机 Agent 还在线时，人主动退出、
 * 别的程序让它退出（SIGTERM 等）都先问这一句（mac-book #716，见 main.ts 的 before-quit）
 */
export function quitPrompt(page: Page): Locator {
  return page.getByRole("alertdialog", { name: /退出后 Hive 会停止|Quitting stops the Hive/ });
}

export const QUIT_AND_STOP = /退出并停止 Hive|Quit and Stop the Hive/;

/**
 * 已经让应用退出了：问「退出后 Hive 会停止」时点「退出并停止 Hive」（没问就直接退），直到自己起的 Server 停掉。
 * 收尾用：前面的用例挂在半路时不知道有没有本机 Agent 在线、会不会问
 */
export async function confirmQuitUntilStopped(page: Page | undefined, port: number): Promise<void> {
  const confirm = page && quitPrompt(page).getByRole("button", { name: QUIT_AND_STOP });
  await expect
    .poll(
      async () => {
        if (!(await serverAlive(port))) return true;
        if (await confirm?.isVisible().catch(() => false))
          await confirm?.click().catch(() => undefined);
        return false;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
}

/**
 * 在当前终端里打印中英混排样例（含折行后写满右边界的长行），检查每一行画出来的字都没有超出终端区域：
 * xterm 量到的字宽和实际画出来的对不上时，越往右越错位，最右边的字会被切掉半个。
 */
export async function expectCjkRowsInside(page: Page, label: string): Promise<void> {
  const sample = path.join(desktopDir, "test/fixtures/cjk-sample.sh");
  const marker = `cjk-${label}-done`;
  await page.locator(".terminal-panel .xterm").click();
  await page.keyboard.type(`clear; sh ${JSON.stringify(sample)}; echo ${marker}`);
  await page.keyboard.press("Enter");
  const rows = page.locator(".terminal-panel .xterm-rows");
  await expect(rows).toContainText(`${marker}`, { timeout: 20_000 });
  await expect(rows).toContainText("写满到右边界");
  // 折行、重排在下一帧画完
  await page.waitForTimeout(300);
  const result = await page.evaluate(() => {
    const screen = document.querySelector(".terminal-panel .xterm-screen")!.getBoundingClientRect();
    const lines = Array.from(document.querySelectorAll(".terminal-panel .xterm-rows > div")).map(
      (row) => {
        const spans = Array.from(row.querySelectorAll("span"));
        const right = Math.max(
          screen.left,
          ...spans.map((span) => span.getBoundingClientRect().right),
        );
        return { text: row.textContent ?? "", right };
      },
    );
    return { left: screen.left, right: screen.right, lines };
  });
  const clipped = result.lines
    .filter((line) => line.right > result.right + 1)
    .map((line) => `${line.text} (+${(line.right - result.right).toFixed(1)}px)`);
  expect(clipped, `${label}: rows drawn past the terminal's right edge`).toEqual([]);
  // 长行确实写到了右边界附近（含中文和全角标点），不然上面的检查没意义
  const reaching = result.lines.filter(
    (line) =>
      /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/.test(line.text) && line.right > result.right - 20,
  );
  expect(reaching.length, `${label}: no CJK row reaches the right edge`).toBeGreaterThan(0);
}
