// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteJoin } from "@superhive/protocol";
import { RemoteJoinsGroup } from "./remote-joins-settings";
import type { LocalAgentsState } from "./local-agents";

const join: RemoteJoin = {
  id: "j1",
  server: "http://10.0.0.2:8787",
  roomId: "kx003",
  name: "guest-bot",
  runtime: "claude",
  access: "read-only",
  cwd: null,
  model: null,
  pid: 100,
  background: true,
  status: "online",
  rooms: [],
  startedAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  stoppedAt: null,
  logFile: null,
  canRestart: true,
  lastError: null,
};

/** jsdom 没有 scrollIntoView：装一个记调用的 */
let scrollIntoView: ReturnType<typeof vi.fn>;

beforeEach(() => {
  // jsdom 没有 CSS.escape：测试里的 id 不带特殊字符，原样返回就行
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: { escape: (value: string) => value },
  });
  scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  });
});
afterEach(() => {
  cleanup();
  delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  delete (globalThis as { CSS?: unknown }).CSS;
});

function local(): LocalAgentsState {
  return {
    enabled: true,
    canManage: true,
    remoteJoins: vi.fn(async () => [join]),
    remoteJoinAction: vi.fn(async () => join),
    removeRemoteJoin: vi.fn(async () => ({ removed: true, left: true })),
  } as unknown as LocalAgentsState;
}

describe("设置 · 这台电脑 · 带到别处的 Agent：从侧栏点过来定位那一行", () => {
  it("滚到那一行、闪一下、焦点落在它第一个按钮上，然后告诉 App 定位完了", async () => {
    const onLocated = vi.fn();
    render(<RemoteJoinsGroup local={local()} focusId="j1" onLocated={onLocated} />);
    // 名字随列表先渲染，定位、滚动和聚焦要等 useEffect 执行完。
    await waitFor(() => expect(onLocated).toHaveBeenCalledTimes(1));
    const row = screen.getByText("guest-bot").closest("li")!;
    expect(row.getAttribute("data-remote-join-id")).toBe("j1");
    expect(row.classList.contains("remote-join-flash")).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    expect(within(row).getAllByRole("button")[0]).toBe(document.activeElement);
  });

  it("App 清掉记录后再打开设置（重新挂载）：不再滚、不闪、不抢焦点；没定位过的不动", async () => {
    const onLocated = vi.fn();
    // 记录没清：重新挂载会再定位一次（这是原来的毛病）
    render(<RemoteJoinsGroup local={local()} focusId="j1" onLocated={onLocated} />);
    await waitFor(() => expect(onLocated).toHaveBeenCalledTimes(1));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    cleanup();
    scrollIntoView.mockClear();
    // App 在定位完成后清掉了记录：正常从齿轮打开设置，focusId 是 undefined
    render(<RemoteJoinsGroup local={local()} focusId={undefined} onLocated={onLocated} />);
    await screen.findByText("guest-bot");
    expect(scrollIntoView).not.toHaveBeenCalled();
    const row = screen.getByText("guest-bot").closest("li")!;
    expect(row.classList.contains("remote-join-flash")).toBe(false);
    expect(document.activeElement).not.toBe(within(row).getAllByRole("button")[0]);
    // 只定位过那一次；在设置里来回切分页（同一个实例再渲染）也不会再定位
    expect(onLocated).toHaveBeenCalledTimes(1);
    fireEvent.click(within(row).getByRole("button", { name: "让它离线" }));
    expect(scrollIntoView).not.toHaveBeenCalled();
    await act(async () => undefined);
  });
});
