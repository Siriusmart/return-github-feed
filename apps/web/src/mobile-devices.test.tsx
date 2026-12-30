// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MobileAccess } from "@superhive/protocol/mobile";
import { MobileDevicesPanel } from "./mobile-devices";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
function panel(enabled = true, count = 17) {
  const choices = Array.from({ length: count }, (_, i) => ({
    roomId: "room" + i,
    name: "项目 " + (i === 1 ? 0 : i),
    username: "Alex",
    memberId: "member" + i,
  }));
  const access: MobileAccess = {
    origin: enabled ? "https://example.org" : null,
    choices,
    pending: [],
    devices: [],
  };
  const local = {
    mobileDevices: vi.fn<(signal?: AbortSignal) => Promise<MobileAccess>>(async () => access),
    pairMobile: vi.fn(async () => ({
      id: "temporary",
      expiresAt: new Date(Date.now() + 300000).toISOString(),
      code: "https://example.org/#once",
      qrDataUrl: "data:image/png;base64,AA==",
    })),
    revokeMobile: vi.fn(async () => {}),
  };
  const view = render(<MobileDevicesPanel local={local} />);
  expect(local.mobileDevices).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("手机配对"));
  return { local, view, access };
}

function holdCancellation(local: ReturnType<typeof panel>["local"]) {
  let fail!: () => void;
  local.revokeMobile.mockImplementationOnce(
    () =>
      new Promise<void>((_, reject) => {
        fail = () => reject(Error("offline"));
      }),
  );
  return () => fail();
}

async function startPairing() {
  const state = panel(true, 2);
  fireEvent.click(await screen.findByLabelText("添加房间和署名"));
  fireEvent.click(await screen.findByRole("option", { name: /room0/ }));
  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(screen.getByText("生成手机配对码"));
  });
  const device = {
    id: "temporary",
    name: "Studio phone",
    rooms: ["room0"],
    canAct: false,
    expiresAt: "2030-01-01T00:00:00Z",
  };
  const cancel = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取消配对" }));
    });
  return { ...state, cancel, redeemed: { ...state.access, devices: [device] } };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("手机配对", () => {
  it.each([3100, 4500])(
    "accepts a redeemed code after a failed cancel and a %i ms poll",
    async (ms) => {
      const { local, cancel, redeemed } = await startPairing();
      local.revokeMobile.mockRejectedValueOnce(Error("offline"));
      await cancel();
      expect(screen.getByRole("alert")).toBeTruthy();
      local.mobileDevices.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return redeemed;
      });
      await advance(3000 + ms);
      expect(screen.queryByAltText("手机配对码")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText(/Studio phone/)).toBeTruthy();
      expect(local.mobileDevices).toHaveBeenCalledTimes(2);
      expect(local.revokeMobile).toHaveBeenCalledOnce();
    },
  );
  it("accepts expiry even when every poll takes longer than the interval", async () => {
    const { local, access } = await startPairing();
    const expires = Date.now() + 300000;
    local.mobileDevices.mockImplementation(async () => {
      const pending = Date.now() < expires ? ["temporary"] : [];
      await new Promise((resolve) => setTimeout(resolve, 4500));
      return { ...access, pending };
    });
    await advance(290000);
    expect(screen.getByAltText("手机配对码")).toBeTruthy();
    await advance(25000);
    expect(screen.queryByAltText("手机配对码")).toBeNull();
    expect(screen.getByText("生成手机配对码")).toBeTruthy();
    expect(local.revokeMobile).not.toHaveBeenCalled();
  });
  it.each([false, true])("shows a phone paired before cancellation, retry=%s", async (retry) => {
    const { local, cancel, redeemed } = await startPairing();
    if (retry) {
      local.revokeMobile.mockRejectedValueOnce(Error("offline"));
      await cancel();
    }
    local.mobileDevices.mockResolvedValue(redeemed);
    await cancel();
    expect(screen.getByText(/Studio phone/)).toBeTruthy();
    expect(screen.queryByAltText("手机配对码")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(local.revokeMobile).toHaveBeenLastCalledWith("temporary", true);
    expect(local.mobileDevices).toHaveBeenCalledTimes(2);
  });
  it("aborts a hung poll and accepts a later refresh", async () => {
    const { local, redeemed } = await startPairing();
    local.mobileDevices
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue(redeemed);
    await advance(3000);
    const signal = local.mobileDevices.mock.calls[1]?.[0];
    await advance(14999);
    expect(local.mobileDevices).toHaveBeenCalledTimes(2);
    expect(signal?.aborted).toBe(false);
    await advance(1);
    expect(signal?.aborted).toBe(true);
    await advance(3000);
    expect(screen.getByText(/Studio phone/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("stops offering an overdue code while offline without deciding whether it was redeemed", async () => {
    const { local, redeemed } = await startPairing();
    local.mobileDevices.mockRejectedValue(Error("offline"));
    await advance(299999);
    expect(screen.getByAltText("手机配对码")).toBeTruthy();
    await advance(1);
    expect(screen.queryByAltText("手机配对码")).toBeNull();
    expect(screen.queryByText("复制配对码")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("配对码可能已过期");
    expect(screen.getByText("取消配对")).toBeTruthy();
    local.mobileDevices.mockResolvedValue(redeemed);
    await act(async () => {
      fireEvent.click(screen.getByText("刷新"));
    });
    expect(screen.getByText(/Studio phone/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(local.revokeMobile).not.toHaveBeenCalled();
  });
  it("discards a stale poll on cancellation, and aborts the next one on close", async () => {
    const { local, cancel, view, redeemed, access } = await startPairing();
    let resolve!: (result: MobileAccess) => void;
    local.mobileDevices
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      )
      .mockResolvedValue(redeemed);
    await advance(3000);
    await cancel();
    expect(local.mobileDevices.mock.calls[1]?.[0]?.aborted).toBe(true);
    await act(async () => {
      resolve({ ...access, pending: ["temporary"] });
    });
    expect(screen.getByText(/Studio phone/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText("生成手机配对码"));
    });
    local.mobileDevices.mockImplementationOnce(() => new Promise(() => {}));
    await advance(3000);
    const signal = local.mobileDevices.mock.calls.at(-1)?.[0];
    view.unmount();
    expect(signal?.aborted).toBe(true);
    await advance(30000);
    expect(local.mobileDevices).toHaveBeenCalledTimes(4);
  });
  it("requires a configured HTTPS origin", async () => {
    const { local } = panel(false);
    await screen.findByText(/请先保存手机可访问的/);
    expect(screen.queryByText("生成手机配对码")).toBeNull();
    expect(local.pairMobile).not.toHaveBeenCalled();
  });
  it("distinguishes duplicate names and restores focus when the last available room is selected", async () => {
    panel(true, 2);
    const add = await screen.findByLabelText("添加房间和署名");
    fireEvent.click(add);
    fireEvent.click(await screen.findByRole("option", { name: /room0/ }));
    expect(document.activeElement).toBe(add);
    fireEvent.click(add);
    fireEvent.click(await screen.findByRole("option", { name: /room1/ }));
    expect(screen.getAllByText("项目 0")).toHaveLength(2);
    expect(screen.getByText(/#room0/)).toBeTruthy();
    expect(screen.getByText(/#room1/)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("checkbox"));
    const remove = screen.getAllByRole("button", { name: "移除" })[0]!;
    remove.focus();
    fireEvent.click(remove);
    expect(document.activeElement).toBe(screen.getByLabelText("添加房间和署名"));
  });
  it.each(["redeemed", "cancelled"])("returns to read only after the code was %s", async (how) => {
    const { local } = panel(true, 2);
    fireEvent.click(await screen.findByLabelText("添加房间和署名"));
    fireEvent.click(await screen.findByRole("option", { name: /room0/ }));
    fireEvent.click(screen.getByRole("checkbox"));
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(screen.getByText("生成手机配对码"));
      });
      expect(screen.getByText(/可派活和回答/).textContent).toContain("#room0");
      const cancel = screen.getByRole("button", { name: "取消配对" });
      expect(document.activeElement).toBe(cancel);
      if (how === "cancelled")
        await act(async () => {
          fireEvent.click(cancel);
        });
      else
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
      const again = screen.getByRole("button", { name: "生成手机配对码" });
      expect(document.activeElement).toBe(again);
      expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
      await act(async () => {
        fireEvent.click(again);
      });
      expect(local.pairMobile).toHaveBeenLastCalledWith(expect.objectContaining({ canAct: false }));
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(["retry", "close", "redeemed"])(
    "retains a failed cancellation until %s",
    async (next) => {
      const { local, view, access } = panel(true, 2);
      fireEvent.click(await screen.findByLabelText("添加房间和署名"));
      fireEvent.click(await screen.findByRole("option", { name: /room0/ }));
      local.mobileDevices.mockResolvedValue({ ...access, pending: ["temporary"] });
      const fail = holdCancellation(local);
      vi.useFakeTimers();
      try {
        await act(async () => {
          fireEvent.click(screen.getByText("生成手机配对码"));
        });
        const cancel = screen.getByRole("button", { name: "取消配对" });
        fireEvent.click(cancel);
        expect(cancel.getAttribute("aria-busy")).toBe("true");
        fireEvent.click(cancel);
        expect(local.revokeMobile).toHaveBeenCalledOnce();
        expect(screen.getByAltText("手机配对码")).toBeTruthy();
        expect(screen.queryByText("生成手机配对码")).toBeNull();
        await act(async () => {
          fail();
        });
        expect(document.activeElement).toBe(cancel);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
        });
        expect(screen.getByRole("alert").textContent).toContain("配对码可能仍有效");
        expect(screen.getByAltText("手机配对码")).toBeTruthy();
        if (next === "close") view.unmount();
        else {
          if (next === "retry")
            await act(async () => {
              fireEvent.click(cancel);
            });
          else {
            local.mobileDevices.mockResolvedValue(access);
            await act(async () => {
              await vi.advanceTimersByTimeAsync(3000);
            });
          }
          expect(screen.queryByRole("alert")).toBeNull();
          expect(screen.queryByAltText("手机配对码")).toBeNull();
          expect(document.activeElement).toBe(
            screen.getByRole("button", { name: "生成手机配对码" }),
          );
          view.unmount();
        }
        expect(local.revokeMobile).toHaveBeenCalledTimes(next === "redeemed" ? 1 : 2);
        expect(local.revokeMobile).toHaveBeenLastCalledWith("temporary", true);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("ignores a late cancellation error once the server has retired the code", async () => {
    const { local } = panel(true, 2);
    fireEvent.click(await screen.findByLabelText("添加房间和署名"));
    fireEvent.click(await screen.findByRole("option", { name: /room0/ }));
    const fail = holdCancellation(local);
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(screen.getByText("生成手机配对码"));
      });
      fireEvent.click(screen.getByText("取消配对"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      const generate = screen.getByRole("button", { name: "生成手机配对码" });
      await act(async () => {
        fail();
      });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByAltText("手机配对码")).toBeNull();
      expect(document.activeElement).toBe(generate);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([false, true])(
    "selects an explicit room, canAct=%s and cancels pending codes only",
    async (canAct) => {
      const { local, view } = panel();
      const trigger = await screen.findByLabelText("添加房间和署名");
      expect(
        (screen.getByText("生成手机配对码").closest("button") as HTMLButtonElement).disabled,
      ).toBe(true);
      fireEvent.click(trigger);
      const filter = await screen.findByLabelText("过滤");
      fireEvent.change(filter, { target: { value: "room16" } });
      fireEvent.click(await screen.findByRole("option", { name: /room16/ }));
      if (canAct) fireEvent.click(screen.getByRole("checkbox"));
      fireEvent.click(screen.getByText("生成手机配对码"));
      await screen.findByAltText("手机配对码");
      expect(local.pairMobile).toHaveBeenCalledWith({
        canAct,
        grants: [{ roomId: "room16", memberId: "member16" }],
      });
      if (canAct) fireEvent.click(screen.getByText("取消配对"));
      else view.unmount();
      await waitFor(() => expect(local.revokeMobile).toHaveBeenCalledWith("temporary", true));
    },
  );
});
