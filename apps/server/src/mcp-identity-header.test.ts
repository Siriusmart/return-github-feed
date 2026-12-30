import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

async function start() {
  const app = await buildApp({
    databasePath: ":memory:",
    token: "test-token",
    staticDir: "/definitely-not-present",
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(() => app.close());
  const port = (app.server.address() as AddressInfo).port;
  const joinAgent = async (username: string, provider?: string, features?: string[]) => {
    const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username,
      participantType: "agent",
      provider,
      features,
      roomId: "general",
      token: "test-token",
    });
    const snapshot = await peer.next((event) => event.type === "room.snapshot");
    return { peer, snapshot };
  };
  const transportFor = (agentHeader: string, compact = false, geminiSchema = false) =>
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": agentHeader,
          ...(compact ? { "X-Hive-Tools": "compact" } : {}),
          ...(geminiSchema ? { "X-Hive-Schema": "gemini" } : {}),
        },
      },
    });
  const mcp = async (agentHeader: string, compact = false, geminiSchema = false) => {
    const transport = transportFor(agentHeader, compact, geminiSchema);
    const client = new Client({ name: "hive-identity-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);
    cleanup.push(() => client.close());
    return client;
  };
  return { joinAgent, mcp, transportFor };
}

describe("Hive MCP 身份头", () => {
  it("批量请求按实际送达的每份 tools/list 回报，不计入同批 ping", async () => {
    const { joinAgent, transportFor } = await start();
    const { peer } = await joinAgent("batch", "agy", ["mcp-tool-stats"]);
    const transport = transportFor("batch");
    transport.setProtocolVersion("2025-03-26");
    const expected: { type: string; count: number; bytes: number }[] = [];
    transport.onmessage = (message) => {
      if (!("result" in message) || !Array.isArray(message.result.tools)) return;
      const tools = message.result.tools;
      expected.push({
        type: "agent.mcp-tool-stats",
        count: tools.length,
        bytes: Buffer.byteLength(JSON.stringify(tools)),
      });
    };
    await transport.start();
    cleanup.push(() => transport.close());
    const list = (id: number | string) => ({ jsonrpc: "2.0" as const, method: "tools/list", id });
    await transport.send([list(0)]);
    await transport.send([list(1), list("two")]);
    await transport.send([{ jsonrpc: "2.0", method: "ping", id: 3 }, list(4)]);
    await vi.waitFor(() => {
      expect(expected).toHaveLength(4);
      expect(peer.events.filter((event) => event.type === "agent.mcp-tool-stats")).toEqual(
        expected,
      );
    });
  });

  it("只向声明支持的 agy 原连接返回这一次 tools/list 的实测统计", async () => {
    const { joinAgent, mcp } = await start();
    const feature = ["mcp-tool-stats"];
    const { peer: current } = await joinAgent("小助手", "agy", feature);
    const { peer: other } = await joinAgent("other", "agy", feature);
    const { peer: old } = await joinAgent("old", "agy");
    const { peer: unrelated } = await joinAgent("unrelated", "gemini", feature);
    const client = await mcp(encodeURIComponent("小助手"));
    const listed = await client.listTools();
    expect(listed.tools.length).toBeGreaterThan(0);
    const json = JSON.stringify(listed.tools);
    expect(Buffer.byteLength(json)).toBeGreaterThan(json.length);
    const isStats = (event: { type: string }) => event.type === "agent.mcp-tool-stats";
    expect(await current.next(isStats)).toEqual({
      type: "agent.mcp-tool-stats",
      count: listed.tools.length,
      bytes: Buffer.byteLength(json),
    });
    await client.callTool({ name: "hive_members_list", arguments: {} });
    for (const name of ["old", "unrelated"]) await (await mcp(name)).listTools();
    // 同一连接随后再取一次，前面几次请求不应产生额外通知。
    await client.listTools();
    await current.next(isStats);
    for (const peer of [current, other, old, unrelated])
      expect(peer.events.some(isStats)).toBe(false);
  });

  it("中文名的 Agent 按 URI 编码发身份头，能正常连上并调用工具", async () => {
    const { joinAgent, mcp } = await start();
    await joinAgent("菜包-claude");
    // HTTP 头只能放 Latin-1：原样放中文名，Node 的 fetch 在发请求前就会抛错
    expect(() => new Headers({ "X-Hive-Agent-Name": "菜包-claude" })).toThrow();
    const client = await mcp(encodeURIComponent("菜包-claude"));
    const result = await client.callTool({ name: "hive_members_list", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain("菜包-claude");
  });

  it("同一成员的精简和完整清单按请求隔离", async () => {
    const { joinAgent, mcp } = await start();
    const { snapshot } = await joinAgent("helper");
    expect(snapshot).toMatchObject({ features: expect.arrayContaining(["compact-hive-tools"]) });
    const small = await mcp("helper", true);
    const full = await mcp("helper");
    expect((await small.listTools()).tools).toHaveLength(10);
    expect((await full.listTools()).tools.length).toBeGreaterThan(10);
    expect(
      (await small.callTool({ name: "hive_members_list", arguments: {} })).isError,
    ).toBeFalsy();
    expect((await small.listTools()).tools).toHaveLength(10);
  });

  it("agy 交替读取精简和完整清单时按实际回包报告数量与字节", async () => {
    const { joinAgent, mcp } = await start();
    const { peer } = await joinAgent("compact-agy", "agy", ["mcp-tool-stats"]);
    const small = await mcp("compact-agy", true);
    const full = await mcp("compact-agy");
    for (const client of [small, full, small]) {
      const { tools } = await client.listTools();
      if (client === small) expect(tools).toHaveLength(10);
      else expect(tools.length).toBeGreaterThan(10);
      expect(await peer.next((event) => event.type === "agent.mcp-tool-stats")).toEqual({
        type: "agent.mcp-tool-stats",
        count: tools.length,
        bytes: Buffer.byteLength(JSON.stringify(tools)),
      });
    }
  });

  it("agy 取清单时去掉 Gemini 不认的字段，调用仍按原定义校验", async () => {
    const { joinAgent, mcp } = await start();
    const { peer } = await joinAgent("agy-schema", "agy", ["mcp-tool-stats"]);
    const client = await mcp("agy-schema", false, true);
    const plain = await mcp("agy-schema");
    const { tools } = await client.listTools();
    const raw = JSON.stringify(tools);
    const seen = new Set<string>();
    const walk = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        seen.add(key === "format" && child === "uuid" ? "format:uuid" : key);
        walk(child);
      }
    };
    walk(tools);
    for (const key of [
      "$schema",
      "additionalProperties",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "default",
      "$ref",
      "oneOf",
      "allOf",
      "format:uuid",
    ])
      expect(seen.has(key), key).toBe(false);
    const read = tools.find((tool) => tool.name === "hive_room_read");
    expect(read?.inputSchema).toMatchObject({
      type: "object",
      properties: { messageId: { type: "string", description: expect.any(String) } },
    });
    expect(await peer.next((event) => event.type === "agent.mcp-tool-stats")).toEqual({
      type: "agent.mcp-tool-stats",
      count: tools.length,
      bytes: Buffer.byteLength(raw),
    });
    const full = JSON.stringify((await plain.listTools()).tools);
    expect(full).toContain('"$schema"');
    const rejected = await client.callTool({
      name: "hive_room_read",
      arguments: { messageId: "not-a-uuid" },
    });
    expect(rejected.isError).toBe(true);
  });

  it("老客户端原样发的 ASCII 名字照常认", async () => {
    const { joinAgent, mcp } = await start();
    await joinAgent("helper");
    const client = await mcp("helper");
    const result = await client.callTool({ name: "hive_members_list", arguments: {} });
    expect(result.isError).toBeFalsy();
  });
});
