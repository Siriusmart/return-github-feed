import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { buildApp } from "./app.js";
import type { SpawnAgent } from "./local-agents.js";
import { Peer } from "./test-peer.js";

/**
 * 房主自己用 hive join 接进来的 Agent：网页上改模型、思考强度，Server 存下推给它的 Bridge（下一轮起生效），
 * 重新接入时再推一次；访客带进来的房主改不了；旧版 Bridge 照实说要先更新。
 */

const cli = { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] };
const probe = async () => ({ installed: false, version: null });

type Event = { type: string } & Record<string, unknown>;

describe("hive join 接进来的 Agent 的设置", () => {
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  async function setup() {
    const spawn = vi.fn<SpawnAgent>(() => ({
      pid: 1000,
      onOutput: () => undefined,
      onExit: () => undefined,
      kill: () => undefined,
    }));
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      logger: false,
      localAgents: { cli, serverUrl: "http://127.0.0.1:8787", spawn, probe },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => app.close());
    const port = (app.server.address() as AddressInfo).port;
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken?: string;
    };
    const owner = { "x-hive-owner": session.ownerToken ?? "" };
    /** 连上、加入房间；order 记下收到的事件类型（看 agent.settings 是不是先于快照） */
    const join = async (
      username: string,
      extra: Record<string, unknown> = {},
      token = "join-token",
      participantType: "agent" | "human" = "agent",
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      const order: string[] = [];
      peer.socket.on("message", (raw) => order.push((JSON.parse(raw.toString()) as Event).type));
      closers.push(() => peer.socket.close());
      peer.send({
        type: "participant.join",
        roomId: "general",
        token,
        username,
        participantType,
        provider: "claude",
        ...extra,
      });
      await peer.next((event) => event.type === "room.snapshot");
      return { peer, order };
    };
    const api = (method: "GET" | "PUT", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: owner,
        ...(payload ? { payload } : {}),
      });
    return { app, join, api };
  }

  const base = "/api/local/rooms/general/remote-agents";

  it("加入时先推设置再给快照；网页上改了推给在线的 Bridge，重新接入时还是那份", async () => {
    const { join, api } = await setup();
    const features = { features: ["settings", "models"] };
    const first = await join("rd-remote", features);
    expect(first.order.indexOf("agent.settings")).toBeGreaterThanOrEqual(0);
    expect(first.order.indexOf("agent.settings")).toBeLessThan(
      first.order.indexOf("room.snapshot"),
    );
    expect(
      (await first.peer.next((event) => event.type === "agent.settings")) as unknown,
    ).toMatchObject({ model: null, effort: null });

    const state = await api("GET", `${base}/rd-remote`);
    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({
      name: "rd-remote",
      provider: "claude",
      online: true,
      supported: true,
      settings: { model: null, effort: null },
    });

    const updated = await api("PUT", `${base}/rd-remote/settings`, {
      model: " claude-opus-5-5 ",
      effort: "high",
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      settings: { model: "claude-opus-5-5", effort: "high" },
    });
    expect(
      (await first.peer.next((event) => event.type === "agent.settings")) as unknown,
    ).toMatchObject({ model: "claude-opus-5-5", effort: "high" });

    // 不认识的强度：不存、不推
    const bad = await api("PUT", `${base}/rd-remote/settings`, { effort: "turbo" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe("LOCAL_AGENT_EFFORT_UNSUPPORTED");

    // 断开（离线）也能改，下次接入时推这份；只改模型时强度留着
    first.peer.socket.close();
    await first.peer.waitClosed();
    await vi.waitFor(async () =>
      expect((await api("GET", `${base}/rd-remote`)).json()).toMatchObject({
        online: false,
        supported: null,
      }),
    );
    expect(
      (await api("PUT", `${base}/rd-remote/settings`, { model: "claude-sonnet-5-5" })).statusCode,
    ).toBe(200);
    const again = await join("rd-remote", features);
    expect(again.order.indexOf("agent.settings")).toBeLessThan(
      again.order.indexOf("room.snapshot"),
    );
    expect(
      (await again.peer.next((event) => event.type === "agent.settings")) as unknown,
    ).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });

    // 恢复成启动命令里的：存的那份清掉
    await api("PUT", `${base}/rd-remote/settings`, { model: null, effort: null });
    expect(
      (await again.peer.next((event) => event.type === "agent.settings")) as unknown,
    ).toMatchObject({ model: null, effort: null });
  });

  it("模型列表转问它的 Bridge；回得不对、断开都说清原因", async () => {
    const { join, api } = await setup();
    const { peer } = await join("rd-remote", { features: ["settings", "models"] });
    const pending = api("GET", `${base}/rd-remote/models?refresh=1`);
    const request = (await peer.next(
      (event) => event.type === "agent.models.request",
    )) as unknown as {
      requestId: string;
      refresh?: boolean;
    };
    expect(request.refresh).toBe(true);
    // 别的 requestId 不认
    peer.send({ type: "agent.models", requestId: crypto.randomUUID(), list: { models: [] } });
    peer.send({
      type: "agent.models",
      requestId: request.requestId,
      list: {
        source: "runtime",
        models: [{ id: "claude-opus-5-5", isDefault: true }, { id: "claude-sonnet-5-5" }],
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    });
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      source: "runtime",
      models: [{ id: "claude-opus-5-5", isDefault: true }, { id: "claude-sonnet-5-5" }],
    });

    const invalid = api("GET", `${base}/rd-remote/models`);
    const second = (await peer.next(
      (event) => event.type === "agent.models.request",
    )) as unknown as {
      requestId: string;
    };
    peer.send({ type: "agent.models", requestId: second.requestId, list: { nope: true } });
    expect((await invalid).statusCode).toBe(502);

    const dropped = api("GET", `${base}/rd-remote/models`);
    await peer.next((event) => event.type === "agent.models.request");
    peer.socket.close();
    const lost = await dropped;
    expect(lost.statusCode).toBe(502);
    expect(lost.json().code).toBe("REMOTE_AGENT_MODELS_FAILED");

    await vi.waitFor(async () =>
      expect((await api("GET", `${base}/rd-remote`)).json().online).toBe(false),
    );
    const offline = await api("GET", `${base}/rd-remote/models`);
    expect(offline.statusCode).toBe(409);
    expect(offline.json().code).toBe("REMOTE_AGENT_OFFLINE");
  });

  it("旧版 Bridge：照实说要先更新，不悄悄存一份它收不到的", async () => {
    const { join, api } = await setup();
    const { peer, order } = await join("rd-old");
    expect(order).not.toContain("agent.settings");
    expect((await api("GET", `${base}/rd-old`)).json()).toMatchObject({
      online: true,
      supported: false,
    });
    const update = await api("PUT", `${base}/rd-old/settings`, { model: "claude-opus-5-5" });
    expect(update.statusCode).toBe(409);
    expect(update.json().code).toBe("REMOTE_AGENT_BRIDGE_OUTDATED");
    expect(update.json().error).toContain("Bridge 是旧版");
    expect((await api("GET", `${base}/rd-old/models`)).statusCode).toBe(409);
    expect(peer.events.some((event) => event.type === "agent.settings")).toBe(false);
  });

  it("访客带进来的 Agent：房主改不了，也不给它推", async () => {
    const { app, join, api } = await setup();
    const post = async (url: string, payload: object, token: string) =>
      (
        await app.inject({
          method: "POST",
          url,
          headers: { authorization: `Bearer ${token}` },
          payload,
        })
      ).json() as Record<string, unknown>;
    const invite = await post(
      "/api/rooms/general/invites",
      { expiresInMinutes: 60, allowAgents: true },
      "join-token",
    );
    const guest = await post(
      "/api/invites/redeem",
      { token: invite.token, username: "alice" },
      "join-token",
    );
    const agent = await post("/api/guest-agents", { username: "alice-bot" }, String(guest.token));
    // 访客的 Bridge 就算声明了 settings 也不推（它花的是访客自己的额度）
    const { peer, order } = await join(
      "alice-bot",
      { features: ["settings", "models"] },
      String(agent.token),
    );
    expect(order).not.toContain("agent.settings");
    const state = await api("GET", `${base}/alice-bot`);
    expect(state.statusCode).toBe(403);
    expect(state.json().code).toBe("REMOTE_AGENT_GUEST");
    expect(state.json().error).toContain("alice");
    expect(
      (await api("PUT", `${base}/alice-bot/settings`, { model: "claude-opus-5-5" })).statusCode,
    ).toBe(403);
    expect((await api("GET", `${base}/alice-bot/models`)).statusCode).toBe(403);
    expect(peer.events.some((event) => event.type === "agent.models.request")).toBe(false);
  });

  it("没有本机房主凭证的请求不放行", async () => {
    const { app } = await setup();
    const response = await app.inject({ method: "GET", url: `${base}/rd-remote` });
    expect(response.statusCode).toBe(401);
  });

  it("persists and pushes Codex ultra and persistent verbatim, still rejecting unknown levels", async () => {
    const { join, api } = await setup();
    const { peer } = await join("remote-codex", { provider: "codex", features: ["settings"] });
    await peer.next((event) => event.type === "agent.settings");
    const url = `${base}/remote-codex`;
    for (const effort of ["ultra", "persistent"]) {
      const saved = await api("PUT", `${url}/settings`, { effort });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().settings.effort).toBe(effort);
      expect(await peer.next((event) => event.type === "agent.settings")).toMatchObject({ effort });
    }
    expect((await api("PUT", `${url}/settings`, { effort: "turbo" })).statusCode).toBe(400);
    expect((await api("GET", url)).json().settings.effort).toBe("persistent");
  });

  it("远程 agy Agent 支持保存并推送思考强度，拒绝不支持的档位", async () => {
    const { join, api } = await setup();
    const { peer } = await join("rd-remote-agy", {
      provider: "agy",
      features: ["settings", "models"],
    });
    expect((await peer.next((event) => event.type === "agent.settings")) as unknown).toMatchObject({
      model: null,
      effort: null,
    });

    const ok = await api("PUT", `${base}/rd-remote-agy/settings`, {
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().settings).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
    expect((await peer.next((event) => event.type === "agent.settings")) as unknown).toMatchObject({
      model: "gemini-4-neon",
      effort: "xhigh",
    });

    const bad = await api("PUT", `${base}/rd-remote-agy/settings`, { effort: "turbo" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe("LOCAL_AGENT_EFFORT_UNSUPPORTED");
  });
});
