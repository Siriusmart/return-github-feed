// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  DesktopRestartChoice,
  DesktopUpdateCheckResult,
  DesktopUpdateInfo,
  DesktopUpdatesApi,
} from "./desktop-bridge";
import {
  checkDesktopUpdatesNow,
  checkFailedText,
  DesktopUpdateEntry,
  formatProgressSize,
  formatRemaining,
  formatRetryTime,
  formatSpeed,
  noteForLocale,
  proxyText,
} from "./desktop-update";
import { setLocalePreference } from "./i18n";
import { openDesktopUpdateDialog, resetUpdateCenter } from "./update-center";
import { UpdateCorner } from "./update-corner";
import { hoverTooltip } from "./test-hover";

afterEach(() => {
  cleanup();
  resetUpdateCenter();
});

/** 入口 + 右下角（弹窗、进度卡片、检查更新的提示都挂在那里） */
function renderDesktop(
  api: DesktopUpdatesApi | undefined,
  platform = "darwin",
  openProxySettings?: () => void,
) {
  return render(
    <>
      <DesktopUpdateEntry api={api} />
      <UpdateCorner
        desktopApi={api}
        platform={platform}
        {...(openProxySettings ? { openProxySettings } : {})}
      />
    </>,
  );
}

const info: DesktopUpdateInfo = {
  version: "0.4.8",
  currentVersion: "0.4.7",
  publishedAt: "2026-11-30T12:00:00Z",
  notes: ["桌面端会提示新版本 / The desktop app tells you about new versions", "只有中文"],
  assetName: "SuperHive-0.4.8-arm64.dmg",
  assetSize: 129 * 1024 * 1024,
};

function fakeApi(
  initial: DesktopUpdateInfo | null,
  withInstall = false,
  checkNow?: () => Promise<DesktopUpdateCheckResult>,
  cancel?: () => Promise<boolean>,
) {
  // 入口和右下角各订阅一份
  const listeners = new Set<(next: DesktopUpdateInfo | null) => void>();
  let current = initial;
  const api: DesktopUpdatesApi = {
    get: vi.fn(async () => current),
    ...(checkNow ? { checkNow: vi.fn(checkNow) } : {}),
    open: vi.fn(async () => true),
    dismiss: vi.fn(async () => true),
    ...(withInstall ? { install: vi.fn(async () => true), restart: vi.fn(async () => true) } : {}),
    ...(cancel ? { cancel: vi.fn(cancel) } : {}),
    onChange: vi.fn((next) => {
      listeners.add(next);
      return () => {
        listeners.delete(next);
      };
    }),
  };
  return {
    api,
    push: (next: DesktopUpdateInfo | null) => {
      current = next;
      for (const listener of listeners) listener(next);
    },
  };
}

describe("大小、速度、剩余时间、代理的写法", () => {
  it("按 1000 进位，已下载用总大小的单位；太小的留一位小数", () => {
    expect(formatProgressSize(48_200_000, 156_000_000)).toBe("48 / 156 MB");
    expect(formatProgressSize(2_500_000, 156_000_000)).toBe("2.5 / 156 MB");
    expect(formatProgressSize(1_200_000_000, 1_500_000_000)).toBe("1.2 / 1.5 GB");
    expect(formatProgressSize(10, 0)).toBe("");
    expect(formatSpeed(3_200_000)).toBe("3.2 MB/s");
    expect(formatSpeed(820_400)).toBe("820 KB/s");
    expect(formatSpeed(undefined)).toBe("");
    // 没数据进来：显示 0，看得出来卡住了
    expect(formatSpeed(0)).toBe("0 KB/s");
  });

  it("剩余时间：秒按 5 取整，长了按分钟，算不出来或太长不显示", () => {
    expect(formatRemaining(0, 100_000_000, 10_000_000)).toBe("还剩 10 秒");
    expect(formatRemaining(0, 100_000_000, 1_000_000)).toBe("还剩约 2 分钟");
    expect(formatRemaining(0, 100_000_000, 100)).toBe("");
    expect(formatRemaining(0, 100_000_000, undefined)).toBe("");
    expect(formatRemaining(100, 100, 5)).toBe("");
  });

  it("代理和状态栏一个说法", () => {
    expect(proxyText({ source: "system" })).toBe("代理：跟随系统");
    expect(proxyText({ source: "none" })).toBe("代理：不用代理（直连）");
    expect(proxyText({ source: "env", url: "http://127.0.0.1:7890" })).toBe(
      "代理：http://127.0.0.1:7890（启动 Hive 时的环境变量）",
    );
  });
});

describe("noteForLocale", () => {
  it("按界面语言取中英文的一半，没有分隔就原样", () => {
    expect(noteForLocale("新功能 / New feature", "zh-CN")).toBe("新功能");
    expect(noteForLocale("新功能 / New feature", "en")).toBe("New feature");
    expect(noteForLocale("A / B / C", "en")).toBe("B / C");
    expect(noteForLocale("只有中文", "en")).toBe("只有中文");
  });
});

describe("DesktopUpdateEntry", () => {
  it("不在桌面端或没有新版时什么都不显示", async () => {
    const { container } = render(<DesktopUpdateEntry api={undefined} />);
    expect(container.innerHTML).toBe("");
    const { api } = fakeApi(null);
    const second = render(<DesktopUpdateEntry api={api} />);
    await act(async () => undefined);
    expect(second.container.innerHTML).toBe("");
    renderDesktop(api);
    await act(async () => undefined);
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("有新版时显示入口，点开看版本和说明，下载只告诉桌面端打开哪一个", async () => {
    const { api } = fakeApi(info);
    renderDesktop(api);
    fireEvent.click(await screen.findByRole("button", { name: "有新版本 0.4.8" }));
    const dialog = screen.getByRole("dialog", { name: "有新版本 0.4.8" });
    expect(dialog.textContent).toContain("你现在用的是 0.4.7");
    expect(dialog.textContent).toContain("桌面端会提示新版本");
    expect(dialog.textContent).not.toContain("The desktop app");
    expect(dialog.textContent).toContain("拖进「应用程序」");

    fireEvent.click(screen.getByRole("button", { name: "完整发布说明" }));
    expect(api.open).toHaveBeenLastCalledWith("release");
    fireEvent.click(screen.getByRole("button", { name: /^下载/ }));
    expect(api.open).toHaveBeenLastCalledWith("download");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Windows 上提示覆盖安装", async () => {
    const { api } = fakeApi(info);
    renderDesktop(api, "win32");
    fireEvent.click(await screen.findByRole("button", { name: "有新版本 0.4.8" }));
    expect(screen.getByRole("dialog").textContent).toContain("覆盖安装");
  });

  it("忽略这个版本后入口马上收起，并告诉桌面端", async () => {
    const { api } = fakeApi(info);
    renderDesktop(api);
    fireEvent.click(await screen.findByRole("button", { name: "有新版本 0.4.8" }));
    fireEvent.click(screen.getByRole("button", { name: "忽略这个版本" }));
    expect(api.dismiss).toHaveBeenCalledWith("0.4.8");
    expect(screen.queryByRole("button", { name: "有新版本 0.4.8" })).toBeNull();
  });

  it("桌面端后来查到新版时出现，收回时消失", async () => {
    const { api, push } = fakeApi(null);
    renderDesktop(api);
    await act(async () => undefined);
    expect(screen.queryByRole("button", { name: /有新版本/ })).toBeNull();
    act(() => push({ ...info, version: "0.4.9" }));
    expect(screen.getByRole("button", { name: "有新版本 0.4.9" })).toBeTruthy();
    act(() => push(null));
    expect(screen.queryByRole("button", { name: /有新版本/ })).toBeNull();
  });

  describe("检查更新", () => {
    it("已是最新：右下角先说正在检查，再说已是最新版本，可以关掉", async () => {
      let resolve: (value: DesktopUpdateCheckResult) => void = () => undefined;
      const { api } = fakeApi(null, true, () => new Promise((done) => (resolve = done)));
      renderDesktop(api);
      let checking: Promise<void> = Promise.resolve();
      act(() => {
        checking = checkDesktopUpdatesNow(api);
      });
      expect((await screen.findByRole("status")).textContent).toContain("正在检查更新…");
      // 检查中再点一次不重复发请求
      await act(() => checkDesktopUpdatesNow(api));
      expect(api.checkNow).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolve({ status: "latest", currentVersion: "0.4.9" });
        await checking;
      });
      expect(screen.getByRole("status").textContent).toContain("已是最新版本 0.4.9");
      fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("有新版本时直接打开更新弹窗，之前在这里忽略过的版本也重新提示", async () => {
      const { api, push } = fakeApi(info, true, async () => {
        push(info);
        return { status: "available", currentVersion: "0.4.7" };
      });
      renderDesktop(api);
      fireEvent.click(await screen.findByRole("button", { name: "有新版本 0.4.8" }));
      fireEvent.click(screen.getByRole("button", { name: "忽略这个版本" }));
      act(() => push(null));
      expect(screen.queryByRole("button", { name: /有新版本/ })).toBeNull();
      await act(() => checkDesktopUpdatesNow(api));
      expect(screen.getByRole("dialog", { name: "有新版本 0.4.8" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "有新版本 0.4.8" })).toBeTruthy();
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("已经在下载：直接展开进度卡片，不再去查", async () => {
      const { api } = fakeApi(
        {
          ...info,
          install: {
            available: true,
            size: 200,
            state: { phase: "downloading", received: 20, total: 200 },
          },
        },
        true,
        async () => ({ status: "latest", currentVersion: "0.4.7" }),
      );
      renderDesktop(api);
      await screen.findByRole("region", { name: "正在下载 0.4.8" });
      fireEvent.click(screen.getByRole("button", { name: "收起到状态栏" }));
      await act(() => checkDesktopUpdatesNow(api));
      expect(screen.getByRole("region", { name: "正在下载 0.4.8" })).toBeTruthy();
      expect(api.checkNow).not.toHaveBeenCalled();
    });

    it("没查成、开发版、桌面端出错时各说一句原因，不误报最新", async () => {
      const results: Array<DesktopUpdateCheckResult | Error> = [
        { status: "failed", currentVersion: "0.4.7" },
        {
          status: "failed",
          currentVersion: "0.4.7",
          proxy: { source: "manual", url: "http://***:***@127.0.0.1:7890" },
        },
        { status: "disabled", currentVersion: "0.0.0" },
        new Error("ipc"),
      ];
      const { api } = fakeApi(null, true, async () => {
        const next = results.shift()!;
        if (next instanceof Error) throw next;
        return next;
      });
      renderDesktop(api);
      await act(() => checkDesktopUpdatesNow(api));
      expect(screen.getByRole("status").textContent).toBe(
        "没能检查更新，可能是网络问题，稍后再试。",
      );
      // 桌面端说了走的是哪种代理：一起写出来（地址是打过码的）
      await act(() => checkDesktopUpdatesNow(api));
      expect(screen.getByRole("status").textContent).toBe(
        "没能检查更新，可能是网络问题，稍后再试。代理：手动 http://***:***@127.0.0.1:7890",
      );
      await act(() => checkDesktopUpdatesNow(api));
      expect(screen.getByRole("status").textContent).toBe("这是开发版，不检查更新。");
      await act(() => checkDesktopUpdatesNow(api));
      expect(screen.getByRole("status").textContent).toContain("没能检查更新");
    });

    it("被 GitHub 限流时照实说、写明几点能再查（本地时间），不说成网络问题", async () => {
      // 只把「现在」定在重置的同一天：哪天跑都只写几点，不多出日期（定时器照常走）
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 11, 4, 16, 30));
      onTestFinished(() => {
        vi.useRealTimers();
      });
      // 本地 17:06:12 重置：进到下一分钟写 17:07
      const retryAt = new Date(2026, 11, 4, 17, 6, 12).getTime();
      const results: DesktopUpdateCheckResult[] = [
        {
          status: "failed",
          currentVersion: "0.6.1",
          reason: "rate-limited",
          retryAt,
          proxy: { source: "system" },
        },
        { status: "failed", currentVersion: "0.6.1", reason: "rate-limited" },
      ];
      const { api } = fakeApi(null, true, async () => results.shift()!);
      renderDesktop(api);
      await act(() => checkDesktopUpdatesNow(api));
      const text = screen.getByRole("status").textContent ?? "";
      expect(text).toBe("没能检查更新：被 GitHub 限流了（同一网络出口查得太多），17:07 以后再查。");
      expect(text).not.toContain("网络问题");
      // GitHub 没说几点
      await act(() => checkDesktopUpdatesNow(api));
      expect(screen.getByRole("status").textContent).toBe(
        "没能检查更新：被 GitHub 限流了（同一网络出口查得太多），稍后再查。",
      );
    });

    it("限流提示的时间：今天只写几点，不是今天带上日期；英文界面用英文", () => {
      const now = new Date(2026, 11, 4, 16, 30).getTime();
      expect(formatRetryTime(new Date(2026, 11, 4, 17, 6, 0).getTime(), "zh-CN", now)).toBe(
        "17:06",
      );
      expect(formatRetryTime(new Date(2026, 11, 5, 0, 20, 30).getTime(), "zh-CN", now)).toBe(
        "12月5日 00:21",
      );
      expect(formatRetryTime(new Date(2026, 11, 4, 17, 6, 0).getTime(), "en", now)).toBe("5:06 PM");
      setLocalePreference("en");
      try {
        expect(
          checkFailedText(
            { status: "failed", currentVersion: "0.6.1", reason: "rate-limited", retryAt: now },
            now,
          ),
        ).toBe(
          "Couldn't check for updates: GitHub is rate-limiting this network address. Try again after 4:30 PM.",
        );
      } finally {
        setLocalePreference("zh-CN");
      }
    });
  });

  describe("应用内更新", () => {
    const withInstall = (
      install: NonNullable<DesktopUpdateInfo["install"]>,
    ): DesktopUpdateInfo => ({
      ...info,
      install,
    });
    const idle = { phase: "idle" } as const;

    it("能直接更新时主按钮是「下载并更新」，只告诉桌面端版本号，确认后改在右下角看进度", async () => {
      const { api, push } = fakeApi(
        withInstall({ available: true, size: 120_000_000, state: idle }),
        true,
      );
      renderDesktop(api);
      fireEvent.click(await screen.findByRole("button", { name: "有新版本 0.4.8" }));
      const dialog = screen.getByRole("dialog");
      expect(dialog.textContent).toContain("下次退出时再换");
      expect(within(dialog).getByRole("button", { name: /下载并更新.*120 MB/ })).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: /^下载并更新/ }));
      expect(api.install).toHaveBeenCalledWith("0.4.8");
      // 确认后弹窗关掉，进度改在右下角的卡片里看
      expect(screen.queryByRole("dialog")).toBeNull();
      act(() =>
        push(
          withInstall({
            available: true,
            size: 120_000_000,
            state: { phase: "downloading", received: 30_000_000, total: 120_000_000 },
          }),
        ),
      );
      const card = screen.getByRole("region", { name: "正在下载 0.4.8" });
      expect(within(card).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    });

    it("下载中显示百分比、已下载 / 总大小、速度和剩余时间，入口也显示百分比", async () => {
      const { api, push } = fakeApi(
        withInstall({
          available: true,
          size: 156_000_000,
          state: { phase: "downloading", received: 0, total: 156_000_000, cancelable: true },
        }),
        true,
      );
      renderDesktop(api);
      const card = await screen.findByRole("region", { name: "正在下载 0.4.8" });
      // 还没收到数据：说在连接，进度条来回扫，不显示 0%
      expect(card.textContent).toContain("正在连接…");
      expect(card.textContent).toContain("156 MB");
      expect(card.textContent).not.toContain("0%");
      expect(within(card).getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
      act(() =>
        push(
          withInstall({
            available: true,
            size: 156_000_000,
            state: {
              phase: "downloading",
              received: 39_000_000,
              total: 156_000_000,
              bytesPerSecond: 3_200_000,
              cancelable: true,
            },
          }),
        ),
      );
      expect(within(card).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
      expect(card.textContent).toContain("25%");
      expect(card.textContent).toContain("39 / 156 MB · 3.2 MB/s");
      expect(card.textContent).toContain("还剩 40 秒");
      expect(screen.getByRole("button", { name: "正在下载新版本 25%" })).toBeTruthy();
    });

    it("网络卡住了：速度降到 0，写「网络卡住了，正在重试」；数据又来了就恢复", async () => {
      const downloading = (extra: Record<string, unknown>) =>
        withInstall({
          available: true,
          size: 156_000_000,
          state: {
            phase: "downloading",
            received: 39_000_000,
            total: 156_000_000,
            cancelable: true,
            ...extra,
          } as never,
        });
      const { api, push } = fakeApi(
        downloading({ bytesPerSecond: 0 }),
        true,
        undefined,
        async () => true,
      );
      renderDesktop(api);
      const card = await screen.findByRole("region", { name: "正在下载 0.4.8" });
      // 刚没数据：速度是 0，不显示剩余时间
      expect(card.textContent).toContain("39 / 156 MB · 0 KB/s");
      expect(card.textContent).not.toContain("还剩");
      expect(card.textContent).not.toContain("网络卡住了");
      act(() => push(downloading({ bytesPerSecond: 0, stalled: true })));
      expect(card.textContent).toContain("网络卡住了，正在重试…");
      // 进度照旧，取消照样能点
      expect(within(card).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
      expect(within(card).getByRole("button", { name: "取消" })).toBeTruthy();
      act(() => push(downloading({ bytesPerSecond: 3_200_000 })));
      expect(card.textContent).not.toContain("网络卡住了");
      expect(card.textContent).toContain("还剩 40 秒");
    });

    it("还没收到数据就断了、在重试：说卡住了，不说在连接", async () => {
      const { api } = fakeApi(
        withInstall({
          available: true,
          size: 156_000_000,
          state: {
            phase: "downloading",
            received: 0,
            total: 156_000_000,
            cancelable: true,
            stalled: true,
          },
        }),
        true,
      );
      renderDesktop(api);
      const card = await screen.findByRole("region", { name: "正在下载 0.4.8" });
      expect(card.textContent).toContain("网络卡住了，正在重试…");
      expect(card.textContent).not.toContain("正在连接…");
    });

    it("不知道大小时（老版本桌面端的 Windows）只说在下载；校验中进度条来回扫", async () => {
      const { api, push } = fakeApi(
        withInstall({
          available: true,
          size: 200,
          state: { phase: "downloading", received: 0, total: 0 },
        }),
        true,
      );
      renderDesktop(api);
      await screen.findByRole("region", { name: "正在下载 0.4.8" });
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
      expect(screen.getByRole("region").textContent).toContain("下载中…");
      act(() => push(withInstall({ available: true, size: 200, state: { phase: "verifying" } })));
      const verifying = screen.getByRole("region", { name: "正在校验 0.4.8" });
      expect(within(verifying).getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
      expect(verifying.textContent).toContain("马上就好");
    });

    it("下载中、能中断的校验中可以取消：不用确认，回到「有新版本」并说一句", async () => {
      const downloading = withInstall({
        available: true,
        size: 200,
        state: { phase: "downloading", received: 100, total: 200, cancelable: true },
      });
      const { api, push } = fakeApi(downloading, true, undefined, async () => {
        push(withInstall({ available: true, size: 200, state: idle }));
        return true;
      });
      renderDesktop(api);
      const card = await screen.findByRole("region", { name: "正在下载 0.4.8" });
      await act(async () => {
        fireEvent.click(within(card).getByRole("button", { name: "取消" }));
      });
      expect(api.cancel).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("region")).toBeNull();
      expect(screen.getByRole("status").textContent).toContain("已取消下载");
      // 入口回到「有新版本」，点开还能重新下载
      fireEvent.click(screen.getByRole("button", { name: "有新版本 0.4.8" }));
      expect(screen.getByRole("button", { name: /^下载并更新/ })).toBeTruthy();

      act(() =>
        push(
          withInstall({
            available: true,
            size: 200,
            state: { phase: "verifying", cancelable: true },
          }),
        ),
      );
      expect(
        within(screen.getByRole("dialog")).getByRole("button", { name: "取消下载" }),
      ).toBeTruthy();
    });

    it("Windows 在装（不能中断）、老版本桌面端没有取消接口：不放取消按钮", async () => {
      const { api } = fakeApi(
        withInstall({
          available: true,
          size: 156_000_000,
          state: { phase: "verifying", cancelable: false },
        }),
        true,
        undefined,
        async () => true,
      );
      renderDesktop(api, "win32");
      const card = await screen.findByRole("region", { name: "正在安装 0.4.8" });
      expect(card.textContent).toContain("已下载 156 MB");
      expect(card.textContent).toContain("这一步不能中断");
      expect(within(card).queryByRole("button", { name: "取消" })).toBeNull();
      cleanup();
      resetUpdateCenter();

      const old = fakeApi(
        withInstall({
          available: true,
          size: 200,
          state: { phase: "downloading", received: 100, total: 200 },
        }),
        true,
      );
      renderDesktop(old.api);
      const oldCard = await screen.findByRole("region", { name: "正在下载 0.4.8" });
      expect(within(oldCard).queryByRole("button", { name: "取消" })).toBeNull();
    });

    it("Windows 改用系统自带的下载方式：写明只认系统代理，看不到进度、不能取消；失败时写明也试过", async () => {
      const { api, push } = fakeApi(
        withInstall({
          available: true,
          size: 156_000_000,
          state: {
            phase: "downloading",
            received: 0,
            total: 0,
            cancelable: false,
            fallback: true,
          },
        }),
        true,
        undefined,
        async () => true,
      );
      renderDesktop(api, "win32");
      const card = await screen.findByRole("region", { name: "正在下载 0.4.8" });
      expect(card.textContent).toContain("改用系统自带的下载方式（只认系统代理）");
      expect(card.textContent).toContain("看不到进度，也不能取消");
      // 不是「正在连接…」，也没有百分比、取消
      expect(card.textContent).not.toContain("正在连接");
      expect(card.textContent).not.toContain("%");
      expect(within(card).queryByRole("button", { name: "取消" })).toBeNull();
      // 弹窗里也说清楚，没有「取消下载」
      act(() => openDesktopUpdateDialog());
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("改用系统自带的下载方式（只认系统代理）在后台下载");
      expect(within(dialog).queryByRole("button", { name: "取消下载" })).toBeNull();
      expect(within(dialog).getByRole("button", { name: "下载中…" })).toHaveProperty(
        "disabled",
        true,
      );

      act(() =>
        push(
          withInstall({
            available: true,
            size: 156_000_000,
            state: {
              phase: "failed",
              reason: "proxy",
              proxy: { source: "manual", url: "http://127.0.0.1:7890" },
              fallback: true,
            },
          }),
        ),
      );
      expect(screen.getByRole("dialog").textContent).toContain(
        "改用系统自带的下载方式（只认系统代理）也没成功。",
      );
      // 失败了就不再说「在后台下载」
      expect(screen.getByRole("dialog").textContent).not.toContain("在后台下载");
      const failed = await screen.findByRole("region", { name: "没能直接更新" });
      expect(failed.textContent).toContain("连不上代理服务器");
      expect(failed.textContent).toContain("代理：手动 http://127.0.0.1:7890");
      expect(failed.textContent).toContain("改用系统自带的下载方式（只认系统代理）也没成功");
    });

    it("网络、代理问题失败时写清走的是哪种代理，可以去改代理设置", async () => {
      const openProxySettings = vi.fn();
      const { api, push } = fakeApi(
        withInstall({
          available: true,
          size: 200,
          state: {
            phase: "failed",
            reason: "proxy",
            proxy: { source: "manual", url: "http://***:***@127.0.0.1:7890" },
          },
        }),
        true,
      );
      renderDesktop(api, "darwin", openProxySettings);
      const card = await screen.findByRole("region", { name: "没能直接更新" });
      expect(card.textContent).toContain("连不上代理服务器");
      expect(card.textContent).toContain("代理：手动 http://***:***@127.0.0.1:7890");
      fireEvent.click(within(card).getByRole("button", { name: "网络代理设置" }));
      expect(openProxySettings).toHaveBeenCalled();
      act(() =>
        push(
          withInstall({
            available: true,
            size: 200,
            state: {
              phase: "failed",
              reason: "proxy",
              proxy: { source: "manual", url: "socks5://***:***@127.0.0.1:7891", socksAuth: true },
            },
          }),
        ),
      );
      expect(screen.getByRole("region").textContent).toContain("带账号密码的 SOCKS 代理");
      // 校验不通过跟代理无关：不给代理设置
      act(() =>
        push(
          withInstall({
            available: true,
            size: 200,
            state: { phase: "failed", reason: "checksum" },
          }),
        ),
      );
      expect(screen.queryByRole("button", { name: "网络代理设置" })).toBeNull();
    });

    it("进度卡片可以收起到状态栏，点状态栏里的进度再展开；下完自己再展开一次", async () => {
      const downloading = withInstall({
        available: true,
        size: 200,
        state: { phase: "downloading", received: 100, total: 200 },
      });
      const { api, push } = fakeApi(downloading, true);
      renderDesktop(api);
      await screen.findByRole("region", { name: "正在下载 0.4.8" });
      fireEvent.click(screen.getByRole("button", { name: "收起到状态栏" }));
      expect(screen.queryByRole("region")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "正在下载新版本 50%" }));
      expect(screen.getByRole("region", { name: "正在下载 0.4.8" })).toBeTruthy();
      // 点入口展开卡片，不弹窗
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "收起到状态栏" }));
      act(() => push(withInstall({ available: true, size: 200, state: { phase: "ready" } })));
      const ready = screen.getByRole("region", { name: "新版本 0.4.8 已下载好" });
      // 完成：进度条填满
      expect(within(ready).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("100");
      fireEvent.click(within(ready).getByRole("button", { name: "发布说明" }));
      expect(api.open).toHaveBeenLastCalledWith("release");
    });

    it("下好后右下角「重启以更新」，并说明不重启也会在下次退出时生效", async () => {
      const { api } = fakeApi(
        withInstall({ available: true, size: 200, state: { phase: "ready" } }),
        true,
      );
      renderDesktop(api);
      fireEvent.click(await screen.findByRole("button", { name: "重启以更新到 0.4.8" }));
      const card = screen.getByRole("region", { name: "新版本 0.4.8 已下载好" });
      expect(card.textContent).toContain("下次退出时换上新版本");
      fireEvent.click(within(card).getByRole("button", { name: "重启以更新" }));
      expect(api.restart).toHaveBeenCalled();
    });

    it("失败时说明原因，主按钮退回下载安装包，可以重试", async () => {
      const { api } = fakeApi(
        withInstall({ available: true, size: 200, state: { phase: "failed", reason: "checksum" } }),
        true,
      );
      renderDesktop(api);
      // 右下角卡片：原因 + 重试 / 下载安装包
      const card = await screen.findByRole("region", { name: "没能直接更新" });
      expect(card.textContent).toContain("校验不通过");
      fireEvent.click(within(card).getByRole("button", { name: "重试" }));
      expect(api.install).toHaveBeenCalledTimes(1);
      // 入口打开弹窗看完整说明
      fireEvent.click(screen.getByRole("button", { name: "有新版本 0.4.8" }));
      const dialog = screen.getByRole("dialog");
      expect(within(dialog).getByRole("status").textContent).toContain("校验不通过");
      expect(within(dialog).getByRole("status").textContent).toContain("当前版本不受影响");
      fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
      expect(api.install).toHaveBeenLastCalledWith("0.4.8");
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(within(card).getByRole("button", { name: "下载安装包" }));
      expect(api.open).toHaveBeenLastCalledWith("download");
    });

    it("位置不能写时只给「下载」，并写明原因；Release 没传更新包时不多说", async () => {
      const { api, push } = fakeApi(
        withInstall({ available: false, reason: "translocated", size: 200, state: idle }),
        true,
      );
      renderDesktop(api);
      fireEvent.click(await screen.findByRole("button", { name: "有新版本 0.4.8" }));
      expect(screen.getByRole("status").textContent).toContain("拖进「应用程序」再打开");
      expect(screen.queryByRole("button", { name: /下载并更新/ })).toBeNull();
      expect(screen.getByRole("button", { name: /^下载/ })).toBeTruthy();
      act(() =>
        push(withInstall({ available: false, reason: "no-package", size: 0, state: idle })),
      );
      expect(screen.queryByRole("status")).toBeNull();
    });

    describe("重启前看有没有 Agent 在执行任务", () => {
      const ready = withInstall({ available: true, size: 200, state: { phase: "ready" } });
      const waiting = (agents: string[]) =>
        withInstall({
          available: true,
          size: 200,
          state: { phase: "ready" },
          restart: { phase: "waiting", agents },
        });
      /** 桌面端：check 时按 busy 回答，wait / now 照单收下 */
      function restartApi(initial: DesktopUpdateInfo, busy: string[]) {
        const fake = fakeApi(initial, true);
        fake.api.restart = vi.fn(async (choice?: DesktopRestartChoice) =>
          choice === "check" && busy.length
            ? ({ status: "busy", agents: busy } as const)
            : choice === "wait"
              ? ({ status: "waiting", agents: busy } as const)
              : ({ status: "restarting" } as const),
        );
        fake.api.cancelRestart = vi.fn(async () => true);
        return fake;
      }

      it("没有 Agent 在忙：照旧直接重启", async () => {
        const { api } = restartApi(ready, []);
        renderDesktop(api);
        const card = await screen.findByRole("region", { name: "新版本 0.4.8 已下载好" });
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "重启以更新" }));
        });
        expect(api.restart).toHaveBeenCalledTimes(1);
        expect(api.restart).toHaveBeenCalledWith("check");
        expect(screen.queryByRole("button", { name: "等任务做完再重启（推荐）" })).toBeNull();
      });

      it("有 Agent 在忙：卡片里改成两个选项并列出是谁，选等待交给桌面端去等", async () => {
        const { api } = restartApi(ready, ["rd-claude2", "rd-claude3"]);
        renderDesktop(api);
        const card = await screen.findByRole("region", { name: "新版本 0.4.8 已下载好" });
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "重启以更新" }));
        });
        expect(card.textContent).toContain(
          "rd-claude2、rd-claude3 正在执行任务，重启将中断它们，请确认：",
        );
        expect(within(card).queryByRole("button", { name: "重启以更新" })).toBeNull();
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "等任务做完再重启（推荐）" }));
        });
        expect(api.restart).toHaveBeenLastCalledWith("wait");
      });

      it("有 Agent 在忙：可以立即重启，也可以取消回到「重启以更新」", async () => {
        const { api } = restartApi(ready, ["rd-claude2"]);
        renderDesktop(api);
        const card = await screen.findByRole("region", { name: "新版本 0.4.8 已下载好" });
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "重启以更新" }));
        });
        fireEvent.click(within(card).getByRole("button", { name: "取消" }));
        expect(within(card).getByRole("button", { name: "重启以更新" })).toBeTruthy();
        expect(card.textContent).not.toContain("正在执行任务");
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "重启以更新" }));
        });
        await act(async () => {
          fireEvent.click(
            within(card).getByRole("button", { name: "立即重启，中断正在执行的任务" }),
          );
        });
        expect(api.restart).toHaveBeenLastCalledWith("now");
      });

      it("从弹窗点「重启以更新」：弹窗关掉，要不要等在右下角卡片里问", async () => {
        const { api } = restartApi(ready, ["rd-claude2"]);
        renderDesktop(api);
        await screen.findByRole("region", { name: "新版本 0.4.8 已下载好" });
        act(() => openDesktopUpdateDialog());
        await act(async () => {
          fireEvent.click(
            within(screen.getByRole("dialog")).getByRole("button", { name: "重启以更新" }),
          );
        });
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(api.restart).toHaveBeenCalledWith("check");
        expect(screen.getByRole("button", { name: "等任务做完再重启（推荐）" })).toBeTruthy();
      });

      it("在等时卡片和入口都显示等几个 Agent，可以取消等待或立即重启", async () => {
        const { api, push } = restartApi(waiting(["rd-claude2", "rd-claude3"]), []);
        renderDesktop(api);
        const card = await screen.findByRole("region", { name: "等 2 个 Agent 做完再重启" });
        expect(card.textContent).toContain(
          "rd-claude2、rd-claude3 还在执行任务，做完后自动重启，最多等 30 分钟。",
        );
        expect(within(card).getByRole("progressbar")).toBeTruthy();
        expect(screen.getByRole("button", { name: "等 2 个 Agent 做完再重启" })).toBeTruthy();
        // 名单变了跟着变
        act(() => push(waiting(["rd-claude3"])));
        expect(screen.getByRole("region", { name: "等 1 个 Agent 做完再重启" })).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "取消等待" }));
        expect(api.cancelRestart).toHaveBeenCalledTimes(1);
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "立即重启" }));
        });
        expect(api.restart).toHaveBeenLastCalledWith("now");
        // 桌面端取消了等待：回到「重启以更新」
        act(() => push(ready));
        expect(screen.getByRole("region", { name: "新版本 0.4.8 已下载好" })).toBeTruthy();
      });

      it("在忙的 Agent 多了只点出前三个，完整名单悬停看", async () => {
        const many = ["a1", "a2", "a3", "a4", "a5"];
        const { api } = restartApi(waiting(many), []);
        renderDesktop(api);
        const card = await screen.findByRole("region", { name: "等 5 个 Agent 做完再重启" });
        const text = card.querySelector(".update-card-text");
        expect(text?.textContent).toContain("a1、a2、a3 等 5 个 Agent 还在执行任务");
        expect(text?.textContent).not.toContain("a4");
        expect(await hoverTooltip(text!)).toBe("a1、a2、a3、a4、a5");
      });

      it("收起着时开始等（比如从菜单选的）或等到上限，卡片会自己展开", async () => {
        const { api, push } = restartApi(ready, []);
        renderDesktop(api);
        await screen.findByRole("region", { name: "新版本 0.4.8 已下载好" });
        fireEvent.click(screen.getByRole("button", { name: "收起到状态栏" }));
        expect(screen.queryByRole("region")).toBeNull();
        act(() => push(waiting(["rd-claude2"])));
        expect(screen.getByRole("region", { name: "等 1 个 Agent 做完再重启" })).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "收起到状态栏" }));
        act(() =>
          push(
            withInstall({
              available: true,
              size: 200,
              state: { phase: "ready" },
              restart: { phase: "timeout", agents: ["rd-claude2"] },
            }),
          ),
        );
        expect(screen.getByRole("region", { name: "等了 30 分钟，任务还没做完" })).toBeTruthy();
      });

      it("等到 30 分钟上限：不硬重启，让人选再等、立即重启或以后再说", async () => {
        const { api } = restartApi(
          withInstall({
            available: true,
            size: 200,
            state: { phase: "ready" },
            restart: { phase: "timeout", agents: ["rd-claude2"] },
          }),
          ["rd-claude2"],
        );
        renderDesktop(api);
        const card = await screen.findByRole("region", { name: "等了 30 分钟，任务还没做完" });
        expect(card.className).toContain("warn");
        expect(card.textContent).toContain("rd-claude2 还在执行任务。不重启的话，下次退出时");
        expect(api.restart).not.toHaveBeenCalled();
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "再等 30 分钟" }));
        });
        expect(api.restart).toHaveBeenLastCalledWith("wait");
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "立即重启" }));
        });
        expect(api.restart).toHaveBeenLastCalledWith("now");
        fireEvent.click(within(card).getByRole("button", { name: "以后再说" }));
        expect(api.cancelRestart).toHaveBeenCalledTimes(1);
      });

      it("老版本桌面端不认选择、直接重启（返回 true）：不出选项", async () => {
        const { api } = fakeApi(ready, true);
        renderDesktop(api);
        const card = await screen.findByRole("region", { name: "新版本 0.4.8 已下载好" });
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "重启以更新" }));
        });
        expect(api.restart).toHaveBeenCalledTimes(1);
        expect(within(card).getByRole("button", { name: "重启以更新" })).toBeTruthy();
      });
    });

    it("老版本桌面端没有 install / restart 时照旧只给「下载」", async () => {
      const { api } = fakeApi(withInstall({ available: true, size: 200, state: idle }));
      renderDesktop(api);
      fireEvent.click(await screen.findByRole("button", { name: "有新版本 0.4.8" }));
      expect(screen.queryByRole("button", { name: /下载并更新/ })).toBeNull();
    });

    describe("后台自动下载（auto: true）", () => {
      it("后台下载和校验阶段不弹右下角卡片；点入口才展开，完成后温和弹出「重启以更新」", async () => {
        const { api, push } = fakeApi(
          withInstall({
            available: true,
            size: 156_000_000,
            state: {
              phase: "downloading",
              received: 39_000_000,
              total: 156_000_000,
              bytesPerSecond: 3_200_000,
              cancelable: true,
              auto: true,
            },
          }),
          true,
          undefined,
          async () => true,
        );
        renderDesktop(api);
        // 入口安静显示下载进度，但右下角不自动弹窗或卡片
        const entry = await screen.findByRole("button", { name: "正在下载新版本 25%" });
        expect(screen.queryByRole("region")).toBeNull();

        // 切到校验阶段依然静默不弹出卡片
        act(() =>
          push(
            withInstall({
              available: true,
              size: 156_000_000,
              state: { phase: "verifying", cancelable: true, auto: true },
            }),
          ),
        );
        expect(screen.queryByRole("region")).toBeNull();

        // 点入口才展开查看详情
        fireEvent.click(entry);
        const verifyingCard = screen.getByRole("region", { name: "正在校验 0.4.8" });
        expect(verifyingCard.textContent).toContain("后台自动校验，马上就好");

        // 收起后，下载就绪时再温和展开「重启以更新」
        fireEvent.click(within(verifyingCard).getByRole("button", { name: "收起到状态栏" }));
        expect(screen.queryByRole("region")).toBeNull();
        act(() =>
          push(
            withInstall({
              available: true,
              size: 156_000_000,
              state: { phase: "ready", auto: true },
            }),
          ),
        );
        expect(screen.getByRole("region", { name: "新版本 0.4.8 已下载好" })).toBeTruthy();
      });

      it("后台下载失败静默降级：不弹红色报错卡片，点入口打开弹窗说明原因并可跳代理设置或重试", async () => {
        const openProxySettings = vi.fn();
        const { api, push } = fakeApi(
          withInstall({
            available: true,
            size: 156_000_000,
            state: {
              phase: "downloading",
              received: 10_000_000,
              total: 156_000_000,
              cancelable: true,
              auto: true,
            },
          }),
          true,
        );
        renderDesktop(api, "darwin", openProxySettings);
        await screen.findByRole("button", { name: "正在下载新版本 6%" });
        expect(screen.queryByRole("region")).toBeNull();

        act(() =>
          push(
            withInstall({
              available: true,
              size: 156_000_000,
              state: {
                phase: "failed",
                reason: "proxy",
                proxy: { source: "manual", url: "http://127.0.0.1:7890" },
                auto: true,
              },
            }),
          ),
        );
        // 仍然不弹红卡片打扰用户，入口回到「有新版本」
        expect(screen.queryByRole("region")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "有新版本 0.4.8" }));
        const dialog = screen.getByRole("dialog", { name: "有新版本 0.4.8" });
        expect(dialog.textContent).toContain("后台自动下载没成功");
        expect(dialog.textContent).toContain("代理：手动 http://127.0.0.1:7890");
        expect(within(dialog).getByRole("button", { name: "重试" })).toBeTruthy();
        fireEvent.click(within(dialog).getByRole("button", { name: "网络代理设置" }));
        expect(openProxySettings).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole("dialog")).toBeNull();
      });

      const downloading = (version: string) => ({
        ...withInstall({
          available: true,
          size: 156_000_000,
          state: { phase: "downloading", received: 39_000_000, total: 156_000_000, auto: true },
        }),
        version,
      });

      it("进度刚出现就点（effect 还没跑），卡片照常展开", async () => {
        const { api } = fakeApi(downloading("0.4.8"), true);
        // act 会把 effect 一起跑完，真实浏览器里不会：关掉它，按钮一进页面就点
        const env = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean };
        env.IS_REACT_ACT_ENVIRONMENT = false;
        onTestFinished(() => {
          env.IS_REACT_ACT_ENVIRONMENT = true;
        });
        const clicked = new Promise<void>((done) => {
          const observer = new MutationObserver(() => {
            const entry = screen.queryByRole("button", { name: "正在下载新版本 25%" });
            if (!entry) return;
            observer.disconnect();
            fireEvent.click(entry);
            done();
          });
          observer.observe(document.body, { childList: true, subtree: true });
        });
        renderDesktop(api);
        await clicked;
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(screen.getByRole("region", { name: "正在下载 0.4.8" })).toBeTruthy();
      });

      it("入口先拿到状态、点开后右下角才拿到，卡片照常展开", async () => {
        const { api: entryApi } = fakeApi(downloading("0.4.8"), true);
        const { api: cornerApi, push } = fakeApi(null, true);
        render(
          <>
            <DesktopUpdateEntry api={entryApi} />
            <UpdateCorner desktopApi={cornerApi} platform="darwin" />
          </>,
        );
        fireEvent.click(await screen.findByRole("button", { name: "正在下载新版本 25%" }));
        act(() => push(downloading("0.4.8")));
        expect(screen.getByRole("region", { name: "正在下载 0.4.8" })).toBeTruthy();
      });

      it("点开过上一版的卡片，换成新版本后台下载时不自动弹出，再点才展开", async () => {
        const { api, push } = fakeApi(downloading("0.4.8"), true);
        renderDesktop(api);
        fireEvent.click(await screen.findByRole("button", { name: "正在下载新版本 25%" }));
        act(() => push(downloading("0.4.9")));
        expect(screen.queryByRole("region")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "正在下载新版本 25%" }));
        expect(screen.getByRole("region", { name: "正在下载 0.4.9" })).toBeTruthy();
      });

      it("取消正在查看的后台自动下载后提示本版不再自动下载", async () => {
        const { api, push } = fakeApi(
          withInstall({
            available: true,
            size: 156_000_000,
            state: {
              phase: "downloading",
              received: 39_000_000,
              total: 156_000_000,
              bytesPerSecond: 3_200_000,
              cancelable: true,
              auto: true,
            },
          }),
          true,
          undefined,
          async () => {
            push(withInstall({ available: true, size: 156_000_000, state: idle }));
            return true;
          },
        );
        renderDesktop(api);
        fireEvent.click(await screen.findByRole("button", { name: "正在下载新版本 25%" }));
        const card = screen.getByRole("region", { name: "正在下载 0.4.8" });
        expect(card.textContent).toContain("后台自动下载 · 还剩 40 秒");
        await act(async () => {
          fireEvent.click(within(card).getByRole("button", { name: "取消" }));
        });
        expect(screen.getByRole("status").textContent).toContain("本版不再自动下载");
      });
    });
  });
});
