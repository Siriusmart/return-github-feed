// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopUpdateMode, DesktopUpdateSettings, DesktopUpdatesApi } from "./desktop-bridge";
import { DesktopUpdateSettingsGroup } from "./desktop-update-settings";
import { resetUpdateCenter } from "./update-center";

afterEach(() => {
  cleanup();
  resetUpdateCenter();
});

function fakeApi(initial: Partial<DesktopUpdateSettings> = {}) {
  let state: DesktopUpdateSettings = {
    supported: true,
    mode: "auto",
    canAutoDownload: true,
    ...initial,
  };
  const listeners = new Set<(value: DesktopUpdateSettings) => void>();
  const api: DesktopUpdatesApi = {
    get: vi.fn(async () => null),
    open: vi.fn(async () => true),
    dismiss: vi.fn(async () => true),
    onChange: vi.fn(() => () => undefined),
    checkNow: vi.fn(async () => ({ status: "latest" as const, currentVersion: "0.9.13" })),
    getSettings: vi.fn(async () => state),
    setMode: vi.fn(async (mode: DesktopUpdateMode) => {
      state = { ...state, mode };
      for (const listener of listeners) listener(state);
      return state;
    }),
    onSettingsChange: vi.fn((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };
  const push = (next: DesktopUpdateSettings) => {
    state = next;
    for (const listener of listeners) listener(next);
  };
  return { api, push };
}

describe("DesktopUpdateSettingsGroup", () => {
  it("不在桌面端或老版本桌面端（无设置接口）时不渲染", () => {
    const first = render(<DesktopUpdateSettingsGroup api={undefined} platform="darwin" />);
    expect(first.container.innerHTML).toBe("");
    const oldApi: DesktopUpdatesApi = {
      get: vi.fn(async () => null),
      open: vi.fn(async () => true),
      dismiss: vi.fn(async () => true),
      onChange: vi.fn(() => () => undefined),
    };
    const second = render(<DesktopUpdateSettingsGroup api={oldApi} platform="darwin" />);
    expect(second.container.innerHTML).toBe("");
  });

  it("显示三档模式，能切换并实时响应主进程推送", async () => {
    const { api, push } = fakeApi();
    render(<DesktopUpdateSettingsGroup api={api} platform="darwin" />);
    const auto = await screen.findByRole("radio", { name: /自动下载更新（推荐）/ });
    expect(auto.getAttribute("aria-checked")).toBe("true");
    expect(auto.textContent).toContain("下次退出时自动换上");

    fireEvent.click(screen.getByRole("radio", { name: /仅检查并提示/ }));
    expect(api.setMode).toHaveBeenCalledWith("prompt");
    await act(async () => undefined);
    expect(screen.getByRole("radio", { name: /仅检查并提示/ }).getAttribute("aria-checked")).toBe(
      "true",
    );

    fireEvent.click(screen.getByRole("radio", { name: /关闭自动更新/ }));
    expect(api.setMode).toHaveBeenCalledWith("off");
    await act(async () => undefined);
    expect(screen.getByText("已关闭自动检查，需要时可随时手动检查。")).toBeTruthy();

    // 外部（比如状态栏版本弹层）切换回 auto 时实时同步
    act(() => push({ supported: true, mode: "auto", canAutoDownload: true }));
    expect(auto.getAttribute("aria-checked")).toBe("true");
  });

  it("Windows 展示「下次打开时自动换上」文案", async () => {
    const { api } = fakeApi();
    render(<DesktopUpdateSettingsGroup api={api} platform="win32" />);
    const auto = await screen.findByRole("radio", { name: /自动下载更新（推荐）/ });
    expect(auto.textContent).toContain("下次打开时自动换上");
  });

  it("选择 auto 但当前安装位置不可原地更新时，显示明确提示", async () => {
    const { api } = fakeApi({
      mode: "auto",
      canAutoDownload: false,
      autoDownloadReason: "translocated",
    });
    render(<DesktopUpdateSettingsGroup api={api} platform="darwin" />);
    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain("拖进「应用程序」再打开");
    expect(notice.textContent).toContain("不会后台自动下载");
  });

  it("开发版和环境变量关闭时显示对应说明，不渲染单选组", async () => {
    const dev = fakeApi({ supported: false, reason: "dev", canAutoDownload: false });
    render(<DesktopUpdateSettingsGroup api={dev.api} platform="darwin" />);
    expect(await screen.findByText("开发版不检查更新，也无法自动下载。")).toBeTruthy();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    cleanup();

    const disabled = fakeApi({ supported: false, reason: "disabled", canAutoDownload: false });
    render(<DesktopUpdateSettingsGroup api={disabled.api} platform="darwin" />);
    expect(
      await screen.findByText("已通过环境变量关闭更新检查（SUPERHIVE_DESKTOP_UPDATE_CHECK=0）。"),
    ).toBeTruthy();
  });

  it("切换失败时展示去掉 IPC 前缀的报错并恢复真实状态", async () => {
    const { api } = fakeApi({ mode: "auto" });
    api.setMode = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'superhive:update:settings:set': Error: 保存失败",
      );
    });
    render(<DesktopUpdateSettingsGroup api={api} platform="darwin" />);
    await screen.findByRole("radio", { name: /自动下载更新（推荐）/ });
    fireEvent.click(screen.getByRole("radio", { name: /关闭自动更新/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("保存失败");
  });

  it("点「立即检查更新」先关设置弹窗再触发检查", async () => {
    const { api } = fakeApi({ mode: "off" });
    const onCheckUpdates = vi.fn();
    render(
      <DesktopUpdateSettingsGroup api={api} platform="darwin" onCheckUpdates={onCheckUpdates} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "立即检查更新" }));
    expect(onCheckUpdates).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.checkNow).toHaveBeenCalledTimes(1));
  });
});
