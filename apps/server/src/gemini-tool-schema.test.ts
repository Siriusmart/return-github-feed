import { describe, expect, it, vi } from "vitest";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { adaptGeminiToolList, geminiToolSchema } from "./gemini-tool-schema.js";

const FORBIDDEN = [
  "$schema",
  "additionalProperties",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "default",
  "$ref",
  "oneOf",
  "allOf",
];

function keys(schema: unknown, found = new Set<string>()): Set<string> {
  if (!schema || typeof schema !== "object") return found;
  if (Array.isArray(schema)) {
    for (const item of schema) keys(item, found);
    return found;
  }
  for (const [key, value] of Object.entries(schema)) {
    found.add(key === "format" && value === "uuid" ? "format:uuid" : key);
    keys(value, found);
  }
  return found;
}

describe("Gemini 工具清单", () => {
  it("去掉网关会拒收的字段，保留说明、必填和取值范围", () => {
    const schema = geminiToolSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      required: ["content"],
      properties: {
        content: { type: "string", minLength: 1, maxLength: 100000, description: "正文" },
        messageId: { type: "string", format: "uuid", description: "消息 ID" },
        slot: { type: "string", enum: ["ready", "blocked"] },
        room: { type: "string", pattern: "^[A-Za-z0-9_-]+$" },
        assigneeId: {
          anyOf: [{ type: "string", format: "uuid" }, { type: "null" }],
          default: null,
          description: "负责人",
        },
        expectedVersion: { type: "integer", exclusiveMinimum: 0, maximum: 100 },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 30, default: 20 },
      },
    });
    expect(
      [...keys(schema)].filter((key) => FORBIDDEN.includes(key) || key === "format:uuid"),
    ).toEqual([]);
    expect(schema).toMatchObject({
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", minLength: 1, description: "正文" },
        messageId: { type: "string", description: "消息 ID" },
        slot: { enum: ["ready", "blocked"] },
        room: { pattern: "^[A-Za-z0-9_-]+$" },
        assigneeId: { type: "string", nullable: true, description: "负责人" },
        expectedVersion: { type: "integer", minimum: 1, maximum: 100 },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 30 },
      },
    });
    expect(schema.properties).not.toHaveProperty("assigneeId.anyOf");
    expect(JSON.stringify(schema.properties)).not.toContain("default");
  });

  it("先解开本地 $ref，字符串字段不会变成空对象", () => {
    const schema = geminiToolSchema({
      type: "object",
      properties: {
        resource: { type: "string", pattern: "^[a-z][a-zA-Z0-9_-]{0,39}$", description: "资源" },
        action: { $ref: "#/properties/resource" },
        named: { $ref: "#/properties/resource", description: "动作" },
        to: {
          type: "array",
          items: {
            type: "string",
            maxLength: 254,
            pattern: "^[^@\\s]+@[^@\\s]+$",
          },
        },
        cc: {
          type: "array",
          items: { $ref: "#/properties/to/items" },
          maxItems: 20,
          description: "抄送地址",
        },
        outside: { $ref: "https://example.com/schema" },
      },
    });
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    expect(properties.action).toEqual({
      type: "string",
      pattern: "^[a-z][a-zA-Z0-9_-]{0,39}$",
      description: "资源",
    });
    expect(properties.named).toMatchObject({ type: "string", description: "资源" });
    expect(properties.cc).toEqual({
      type: "array",
      items: { type: "string", maxLength: 254, pattern: "^[^@\\s]+@[^@\\s]+$" },
      maxItems: 20,
      description: "抄送地址",
    });
    for (const field of [properties.action, properties.named, properties.cc?.items]) {
      expect(field).toBeDefined();
      expect(field).not.toMatchObject({ type: "object" });
    }
    expect(properties.outside).toEqual({ type: "string" });
    expect([...keys(schema)].filter((key) => FORBIDDEN.includes(key))).toEqual([]);
  });

  it("引用成环时停住，不留下 $ref", () => {
    const schema = geminiToolSchema({
      type: "object",
      properties: { again: { $ref: "#" } },
    });
    expect(JSON.stringify(schema)).not.toContain('"$ref"');
    expect(schema.properties).toMatchObject({ again: { type: "string" } });
  });

  it("只改同一次 tools/list 的回包", async () => {
    const send = vi.fn<Transport["send"]>().mockResolvedValue(undefined);
    const transport = { send };
    adaptGeminiToolList(transport, [
      { method: "tools/list", id: 1 },
      { method: "ping", id: 2 },
    ]);
    const listed = {
      jsonrpc: "2.0" as const,
      id: 1,
      result: {
        tools: [
          {
            name: "hive_room_read",
            inputSchema: { type: "object", $schema: "draft", properties: {} },
          },
        ],
      },
    };
    const other = { jsonrpc: "2.0" as const, id: 2, result: { ok: true } };
    await transport.send(other);
    await transport.send(listed);
    expect(send.mock.calls[0]?.[0]).toBe(other);
    expect(listed.result.tools[0]?.inputSchema).toEqual({ type: "object", properties: {} });
  });
});
