// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessGate, deviceName } from "./access-gate";

describe("AccessGate", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps retrying while the server is unreachable and moves on once it answers", async () => {
    vi.useFakeTimers();
    let up = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (!up) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({ role: "none", reason: "no_invite" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    render(<AccessGate />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("连接失败")).toBeTruthy();
    expect(screen.getByText("正在自动重试，服务恢复后会直接进入。")).toBeTruthy();
    // 连不上时登不进去，不给「房主登录」入口
    expect(screen.queryByRole("button", { name: "房主登录" })).toBeNull();

    up = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("需要邀请")).toBeTruthy();
  });

  it("times out a request that never answers instead of leaving the splash forever", async () => {
    vi.useFakeTimers();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    );
    render(<AccessGate />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(screen.getByText("连接失败")).toBeTruthy();
    expect(
      screen.getByText("等待 Hive Server 响应超时，请确认服务已启动并检查网络。"),
    ).toBeTruthy();
    expect(screen.getByText("正在自动重试，服务恢复后会直接进入。")).toBeTruthy();
  });

  it("does not overlap slow retries or overwrite a recovered access state", async () => {
    vi.useFakeTimers();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    let finishRetry: ((response: Response) => void) | undefined;
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishRetry = resolve;
          }),
      );
    vi.stubGlobal("fetch", fetchMock);
    render(<AccessGate />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      finishRetry!(
        new Response(JSON.stringify({ role: "none", reason: "no_invite" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.getByText("需要邀请")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("queues a manual retry behind an in-flight request without losing the action", async () => {
    vi.useFakeTimers();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    let finishRetry: ((response: Response) => void) | undefined;
    const access = () =>
      new Response(JSON.stringify({ role: "none", reason: "no_invite" }), {
        headers: { "Content-Type": "application/json" },
      });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishRetry = resolve;
          }),
      )
      .mockImplementationOnce(async () => access());
    vi.stubGlobal("fetch", fetchMock);
    render(<AccessGate />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      finishRetry!(access());
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByText("需要邀请")).toBeTruthy();
  });

  it("redeems a login link once, keeps the device token and strips it from the address bar", async () => {
    localStorage.clear();
    window.history.replaceState(null, "", "/?login=hoi_ticket#build");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(String(url));
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          });
        if (String(url).endsWith("/api/owner-login")) {
          expect(JSON.parse(String(init?.body))).toMatchObject({ ticket: "hoi_ticket" });
          return json({ token: "hod_device" });
        }
        if (String(url).endsWith("/api/access")) {
          const auth = new Headers(init?.headers).get("authorization");
          return json(
            auth === "Bearer hod_device"
              ? { role: "owner", joinToken: "hod_device" }
              : { role: "none", reason: "no_invite" },
          );
        }
        return json({}, 503);
      }),
    );
    render(<AccessGate />);
    await vi.waitFor(() =>
      expect(localStorage.getItem("superhive.owner-token")).toBe("hod_device"),
    );
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#build");
    expect(calls.filter((url) => url.endsWith("/api/owner-login"))).toHaveLength(1);
  });

  it("explains an expired login link instead of silently showing the invite page", async () => {
    localStorage.clear();
    window.history.replaceState(null, "", "/?login=hoi_old#build");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).endsWith("/api/owner-login")
          ? new Response(JSON.stringify({ error: "登录链接无效、已过期或已经用过。" }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            })
          : new Response(JSON.stringify({ role: "none", reason: "no_invite" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
      ),
    );
    render(<AccessGate />);
    await screen.findByText("登录链接无效、已过期或已经用过。");
    expect(localStorage.getItem("superhive.owner-token")).toBeNull();
  });

  it("adds another room's invite to the guest's current identity without asking for a name", async () => {
    localStorage.clear();
    localStorage.setItem("superhive.guest-token", "hvs_alice");
    window.history.replaceState(null, "", "/#design?invite=hvi_design_invite_token");
    const redeemed: unknown[] = [];
    const room = (roomId: string) => ({
      roomId,
      sessionId: "00000000-0000-4000-8000-000000000001",
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
    });
    const guest = {
      role: "guest",
      kind: "human",
      ...room("general"),
      username: "alice",
      rooms: [room("general")],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          });
        if (String(url).endsWith("/api/access")) return json(guest);
        if (String(url).endsWith("/api/invites/redeem")) {
          redeemed.push(JSON.parse(String(init?.body)));
          return json({
            ...guest,
            ...room("design"),
            token: "hvs_alice",
            rooms: [room("general"), room("design")],
          });
        }
        return json({}, 503);
      }),
    );
    render(<AccessGate />);
    await vi.waitFor(() => expect(window.location.hash).toBe("#design"));
    expect(redeemed).toEqual([
      { token: "hvi_design_invite_token", username: "alice", currentToken: "hvs_alice" },
    ]);
    expect(localStorage.getItem("superhive.guest-token")).toBe("hvs_alice");
  });

  it("explains that another name means a new identity when the guest's name is taken there", async () => {
    localStorage.clear();
    localStorage.setItem("superhive.guest-token", "hvs_alice");
    window.history.replaceState(null, "", "/#design?invite=hvi_design_invite_token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          });
        if (String(url).endsWith("/api/access"))
          return json({
            role: "guest",
            kind: "human",
            roomId: "general",
            sessionId: "00000000-0000-4000-8000-000000000001",
            username: "alice",
            expiresAt: null,
            allowAgents: false,
            showTrace: true,
          });
        if (String(url).endsWith("/api/invites/redeem"))
          return json(
            { error: "房间里已经有人用这个名字了，请换一个。", code: "USERNAME_TAKEN" },
            409,
          );
        if (String(url).includes("/api/invites/preview"))
          return json({ roomId: "design", expiresAt: null, state: "valid", roomName: "设计" });
        return json({}, 503);
      }),
    );
    render(<AccessGate />);
    await screen.findByText("房间里已经有人用这个名字了，请换一个。");
    expect(screen.getByRole("heading", { name: "加入 # 设计" })).toBeTruthy();
    // 名字还是原来的：不提示换身份；改了名字才提示
    expect(screen.queryByText(/换个名字加入会换成一个新身份/)).toBeNull();
    fireEvent.change(screen.getByLabelText("你的用户名"), { target: { value: "alice2" } });
    expect(screen.getByText(/换个名字加入会换成一个新身份/)).toBeTruthy();
  });

  describe("交接码（别人的本机 Hive 替网页版加入后打开的）", () => {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const room = (roomId: string) => ({
      roomId,
      sessionId: "00000000-0000-4000-8000-000000000002",
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
    });

    it("换回访客身份、记住名字，交接码从地址栏去掉，不问名字直接进房间", async () => {
      localStorage.clear();
      window.history.replaceState(null, "", "/#kx001?handoff=abcdefghijklmnopqrst");
      const redeemed: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (String(url).endsWith("/api/access"))
            return json({ role: "none", reason: "no_invite" });
          if (String(url).endsWith("/api/guest-handoff/redeem")) {
            redeemed.push(JSON.parse(String(init?.body)));
            return json({
              role: "guest",
              kind: "human",
              ...room("general"),
              username: "alice",
              token: "hvs_alice",
              rooms: [room("general"), room("kx001")],
            });
          }
          return json({}, 503);
        }),
      );
      render(<AccessGate />);
      await vi.waitFor(() =>
        expect(localStorage.getItem("superhive.guest-token")).toBe("hvs_alice"),
      );
      expect(redeemed).toEqual([{ code: "abcdefghijklmnopqrst" }]);
      expect(localStorage.getItem("superhive.username")).toBe("alice");
      expect(window.location.hash).toBe("#kx001");
      expect(screen.queryByLabelText("你的用户名")).toBeNull();
    });

    it("交接码带 session / sessions 参数：去掉交接码但保留会话定位，交给 App 消费后清理 hash", async () => {
      const subId = "11111111-2222-4333-8444-55555555555a";
      for (const suffix of [`session=${subId}`, "sessions=all", "sessions=new"]) {
        cleanup();
        localStorage.clear();
        window.history.replaceState(null, "", `/#kx001?handoff=abcdefghijklmnopqrst&${suffix}`);
        const replaceSpy = vi.spyOn(window.history, "replaceState");
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) => {
            if (String(url).endsWith("/api/access"))
              return json({ role: "none", reason: "no_invite" });
            if (String(url).endsWith("/api/guest-handoff/redeem")) {
              return json({
                role: "guest",
                kind: "human",
                ...room("general"),
                username: "alice",
                token: "hvs_alice",
                rooms: [room("general"), room("kx001")],
              });
            }
            return json({}, 503);
          }),
        );
        render(<AccessGate />);
        await vi.waitFor(() =>
          expect(localStorage.getItem("superhive.guest-token")).toBe("hvs_alice"),
        );
        // AccessGate 剥掉 handoff 时保留 ?session / ?sessions，随后挂载的 App 消费并收尾为 #kx001
        const urls = replaceSpy.mock.calls.map(([, , url]) => String(url));
        expect(urls[0]).toBe(`#kx001?${suffix}`);
        expect(window.location.hash).toBe("#kx001");
        replaceSpy.mockRestore();
      }
    });

    it("交接码过期、用过了：照实说明怎么办，不静默停在空白页", async () => {
      localStorage.clear();
      window.history.replaceState(null, "", "/#kx001?handoff=abcdefghijklmnopqrst");
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).endsWith("/api/access"))
            return json({ role: "none", reason: "no_invite" });
          if (String(url).endsWith("/api/guest-handoff/redeem"))
            return json(
              {
                error:
                  "这个交接码用不了了：它 60 秒内有效，只能用一次。回到原来的页面再点一次这个房间。",
                code: "HANDOFF_INVALID",
              },
              410,
            );
          return json({}, 503);
        }),
      );
      render(<AccessGate />);
      await screen.findByText(
        "这个交接码用不了了：它 60 秒内有效，只能用一次。回到原来的页面再点一次这个房间。",
      );
      expect(window.location.hash).toBe("#kx001");
      expect(localStorage.getItem("superhive.guest-token")).toBeNull();
    });

    it("换不成但这台浏览器自己有访客身份：照常用自己的进去", async () => {
      localStorage.clear();
      localStorage.setItem("superhive.guest-token", "hvs_mine");
      window.history.replaceState(null, "", "/#kx001?handoff=abcdefghijklmnopqrst");
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).endsWith("/api/access"))
            return json({
              role: "guest",
              kind: "human",
              ...room("kx001"),
              username: "bob",
              rooms: [room("kx001")],
            });
          if (String(url).endsWith("/api/guest-handoff/redeem"))
            return json({ error: "过期了", code: "HANDOFF_INVALID" }, 410);
          return json({}, 503);
        }),
      );
      render(<AccessGate />);
      await vi.waitFor(() => expect(window.location.hash).toBe("#kx001"));
      expect(localStorage.getItem("superhive.guest-token")).toBe("hvs_mine");
      expect(screen.queryByText("过期了")).toBeNull();
    });

    describe("这台浏览器在这边已经是另一个访客：不直接顶掉，问一句", () => {
      function stub() {
        localStorage.clear();
        localStorage.setItem("superhive.guest-token", "hvs_mine");
        localStorage.setItem("superhive.username", "bob");
        window.history.replaceState(null, "", "/#kx001?handoff=abcdefghijklmnopqrst");
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) => {
            if (String(url).endsWith("/api/access"))
              return json({
                role: "guest",
                kind: "human",
                ...room("general"),
                username: "bob",
                rooms: [room("general")],
              });
            if (String(url).endsWith("/api/guest-handoff/redeem"))
              return json({
                role: "guest",
                kind: "human",
                ...room("general"),
                username: "mallory",
                token: "hvs_other",
                rooms: [room("general"), room("kx001")],
              });
            return json({}, 503);
          }),
        );
      }

      it("默认继续用原来的：焦点在「继续用」，点了原来的身份原封不动，回到它能进的房间", async () => {
        stub();
        render(<AccessGate />);
        await screen.findByRole("heading", { name: "换成 mallory 的身份？" });
        const keep = screen.getByRole("button", { name: "继续用 bob" });
        expect(document.activeElement).toBe(keep);
        // 还没选：原来的身份没动，交接码已经从地址栏去掉
        expect(localStorage.getItem("superhive.guest-token")).toBe("hvs_mine");
        expect(window.location.hash).toBe("#kx001");
        fireEvent.click(keep);
        await vi.waitFor(() => expect(window.location.hash).toBe("#general"));
        expect(localStorage.getItem("superhive.guest-token")).toBe("hvs_mine");
        expect(localStorage.getItem("superhive.username")).toBe("bob");
      });

      it("确实要换：点「换成」才换过去，进链接里的房间", async () => {
        stub();
        render(<AccessGate />);
        fireEvent.click(await screen.findByRole("button", { name: "换成 mallory" }));
        await vi.waitFor(() =>
          expect(localStorage.getItem("superhive.guest-token")).toBe("hvs_other"),
        );
        expect(localStorage.getItem("superhive.username")).toBe("mallory");
        expect(window.location.hash).toBe("#kx001");
      });
    });

    it("这台浏览器在这边已经是房主：不用交接码，码照样从地址栏去掉", async () => {
      localStorage.clear();
      window.history.replaceState(null, "", "/#kx001?handoff=abcdefghijklmnopqrst");
      const fetchMock = vi.fn(async (url: string) =>
        String(url).endsWith("/api/access") ? json({ role: "owner" }) : json({}, 503),
      );
      vi.stubGlobal("fetch", fetchMock);
      render(<AccessGate />);
      await vi.waitFor(() => expect(window.location.hash).toBe("#kx001"));
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/guest-handoff"))).toBe(
        false,
      );
      expect(localStorage.getItem("superhive.guest-token")).toBeNull();
    });
  });

  it("names the device by system and app", () => {
    expect(
      deviceName(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Lark/7.30.0",
      ),
    ).toBe("iPhone · 飞书");
    expect(
      deviceName(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
      ),
    ).toBe("Windows · Chrome");
  });

  describe("#local=<密钥> 本机兑换与无凭证降级", () => {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    it("URL 带 #local=<密钥> 时 POST /api/local/exchange 兑换 cookie、清掉地址栏 fragment 并清掉旧房主与访客令牌", async () => {
      localStorage.clear();
      localStorage.setItem("superhive.owner-token", "hod_stale");
      localStorage.setItem("superhive.guest-token", "guest_stale");
      window.history.replaceState(null, "", "/#local=secret-hex-value");
      let exchanged = false;
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/api/local/exchange")) {
          expect(init?.method).toBe("POST");
          expect(init?.credentials).toBe("include");
          expect(JSON.parse(String(init?.body))).toEqual({ secret: "secret-hex-value" });
          exchanged = true;
          return json({ ok: true });
        }
        if (String(url).endsWith("/api/access")) {
          expect(init?.credentials).toBe("include");
          expect((init?.headers as Record<string, string>)?.Authorization).toBeUndefined();
          if (exchanged) expect(window.location.hash).toBe("");
          return json(
            exchanged ? { role: "owner", joinToken: "jt" } : { role: "none", reason: "no_invite" },
          );
        }
        if (String(url).endsWith("/api/meta")) {
          return json({
            name: "SuperHive",
            roomId: "general",
            httpUrl: "http://127.0.0.1:8787",
            wsUrl: "ws://127.0.0.1:8787/ws",
            mcpUrl: "http://127.0.0.1:8787/mcp",
          });
        }
        return json({}, 404);
      });
      vi.stubGlobal("fetch", fetchMock);
      render(<AccessGate />);
      await vi.waitFor(() => {
        expect(localStorage.getItem("superhive.owner-token")).toBeNull();
        expect(localStorage.getItem("superhive.guest-token")).toBeNull();
      });
      expect(exchanged).toBe(true);
      expect(window.location.hash).not.toContain("local=");
    });

    it("兑换失败或无凭证手动打开 localhost 时不白屏、不卡住，显示「房主登录」", async () => {
      localStorage.clear();
      window.history.replaceState(null, "", "/#local=expired-secret");
      const fetchMock = vi.fn(async (url: string) => {
        if (String(url).endsWith("/api/local/exchange")) return json({ error: "invalid" }, 401);
        if (String(url).endsWith("/api/access"))
          return json({ role: "none", reason: "no_invite", ownerPassword: true });
        return json({}, 404);
      });
      vi.stubGlobal("fetch", fetchMock);
      render(<AccessGate />);
      expect(await screen.findByText("需要邀请")).toBeTruthy();
      expect(window.location.hash).toBe("");
      const ownerBtn = screen.getByRole("button", { name: "房主登录" });
      expect(ownerBtn).toBeTruthy();
      fireEvent.click(ownerBtn);
      expect(await screen.findByLabelText("房主密码")).toBeTruthy();
      const hint = await screen.findByText(/文件 → 在浏览器中打开/);
      expect(hint.textContent).toContain("hive open");
      expect(hint.textContent).not.toContain("`");
    });
  });
});
