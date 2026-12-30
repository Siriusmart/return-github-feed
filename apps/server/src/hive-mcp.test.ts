import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ChatMessage } from "@superhive/protocol";
import { createHiveMcpServer, observeMcpToolList, type HiveMcpContext } from "./hive-mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

const MESSAGE_ID = "00000000-0000-4000-8000-000000000001";
const TODO_ID = "00000000-0000-4000-8000-000000000009";

function message(content: string): ChatMessage {
  return {
    id: MESSAGE_ID,
    roomId: "general",
    seq: 1,
    senderId: "00000000-0000-4000-8000-000000000002",
    senderName: "writer",
    senderType: "human",
    content,
    mentions: [],
    traceId: "00000000-0000-4000-8000-000000000003",
    hopCount: 0,
    createdAt: "2026-10-31T00:00:00.000Z",
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** 只给用到的几项；reportError 记下 Server 会不会把这次报错当成自己的 bug 归档成故障单 */
async function connect(overrides: Partial<HiveMcpContext>) {
  const reportError = vi.fn();
  const server = createHiveMcpServer({
    roomId: "general",
    username: "helper",
    listMembers: () => [],
    takeInbox: () => undefined,
    markRead: () => undefined,
    now: () => Date.now(),
    timeZone: "UTC",
    formatScheduleTime: (iso: string) => iso,
    reportError,
    ...overrides,
  } as unknown as HiveMcpContext);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "hive-mcp-test", version: "0.1.0" });
  await client.connect(clientTransport);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
  return { call, reportError, client };
}

describe("Hive MCP 取表诊断", () => {
  it("混合批次按原始 ID 匹配乱序回包，区分数字、字符串和通知", async () => {
    const send = vi.fn<Transport["send"]>().mockResolvedValue(undefined);
    const transport = { send };
    const report = vi.fn();
    observeMcpToolList(
      transport,
      [
        { method: "tools/list", id: 0 },
        { method: "ping", id: "0" },
        { method: "tools/list" },
        { method: "tools/list", id: "two" },
        { method: "tools/list", id: 3 },
      ],
      report,
    );
    const tools = [{ name: "工具" }];
    const message = { jsonrpc: "2.0" as const, result: { tools } };
    await transport.send({ ...message, id: "0" });
    await transport.send({ ...message, id: "two" });
    await transport.send({ jsonrpc: "2.0", id: 3, error: { code: -32603, message: "error" } });
    await transport.send({ ...message, id: 0, result: { tools: [] } });
    expect(send).toHaveBeenCalledTimes(4);
    expect(report.mock.calls).toEqual([
      [1, Buffer.byteLength(JSON.stringify(tools))],
      [0, 2],
    ]);
  });

  it("只计算同一请求发出的 tools 数组，空表不是未知，诊断失败不影响发送", async () => {
    const send = vi.fn<Transport["send"]>().mockResolvedValue(undefined);
    const transport = { send };
    const report = vi.fn(() => {
      throw new Error("unwritable");
    });
    observeMcpToolList(transport, { method: "tools/list", id: 0 }, report);
    const message = { jsonrpc: "2.0" as const, id: 0, result: { tools: [] } };
    await transport.send({ ...message, id: 1 });
    await transport.send({ ...message, result: { tools: "not a list" } });
    await transport.send({ jsonrpc: "2.0", id: 0, error: { code: -32603, message: "private" } });
    expect(report).not.toHaveBeenCalled();
    await expect(transport.send(message)).resolves.toBeUndefined();
    expect(report.mock.calls).toEqual([[0, 2]]);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls.at(-1)?.[0]).toBe(message);
    send.mockRejectedValueOnce(new Error("offline"));
    await expect(transport.send(message)).rejects.toThrow("offline");
    expect(report).toHaveBeenCalledTimes(1);
  });
});

it("精简只注册十个协作工具，默认清单和原有权限互不影响", async () => {
  const full = await connect({});
  const small = await connect({ compact: true });
  const tools = (await small.client.listTools()).tools;
  expect(tools.map((tool) => tool.name).sort()).toEqual(
    [
      "hive_room_read",
      "hive_message_send",
      "hive_members_list",
      "hive_attachment_read",
      "hive_ask_human",
      "hive_question_withdraw",
      "hive_invoke",
      "hive_wait",
      "hive_board_read",
      "hive_board_update",
    ].sort(),
  );
  const original = (await full.client.listTools()).tools;
  expect(original.length).toBeGreaterThan(tools.length);
  for (const tool of tools) expect(original).toContainEqual(tool);
  expect((await small.call("hive_todo_add", { title: "unavailable" })).isError).toBe(true);
});

describe("Agent 传错参数不记故障单", () => {
  it("补读的 offset 超出正文时把原话告诉 Agent，不当成 Hive 的问题", async () => {
    const { call, reportError } = await connect({ readMessage: () => message("hi") });
    const result = await call("hive_room_read", { messageId: MESSAGE_ID, offset: 3 });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "offset 超出正文范围；请使用返回的 nextOffset，或从 0 开始读取。" },
    ]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("offset 落在 emoji 中间时同样只提示 Agent", async () => {
    const { call, reportError } = await connect({ readMessage: () => message("a😀b") });
    const result = await call("hive_room_read", { messageId: MESSAGE_ID, offset: 2 });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "offset 不能落在字符的 UTF-16 代理对中间；请使用返回的 nextOffset。" },
    ]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("改待办一项都没给时说清要给什么，不调更新、不记故障单", async () => {
    const updateTodo = vi.fn();
    const { call, reportError } = await connect({ updateTodo });
    const result = await call("hive_todo_update", { todoId: TODO_ID });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "至少要改一项：title、notes、assigneeId 或 completed。" },
    ]);
    expect(updateTodo).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  it("工具里真出了异常照旧记故障单", async () => {
    const { call, reportError } = await connect({
      readMessage: () => {
        throw new TypeError("Cannot read properties of undefined (reading 'content')");
      },
    });
    const result = await call("hive_room_read", { messageId: MESSAGE_ID });
    expect(result.isError).toBe(true);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError.mock.calls[0]![0]).toBeInstanceOf(TypeError);
    expect(reportError.mock.calls[0]![1]).toBe("hive_room_read");
  });
});
