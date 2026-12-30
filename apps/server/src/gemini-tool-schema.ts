import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * Gemini 函数声明只收 OpenAPI 的一小部分字段。zod 转出来的 JSON Schema 多出来的
 * `$schema`、`additionalProperties`、`format: uuid`、`default`、`exclusiveMinimum`
 * 会让网关整次请求回 HTTP 400，且不指出是哪个字段。同一个 Zod 字段用第二次时会写成
 * `$ref`，直接丢掉会把字符串收成空对象，所以先解开这份清单内部的引用。
 * 这里只改给模型看的清单，调用时仍按原来的 Zod 校验。
 */
const KEPT = new Set([
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "enum",
  "items",
  "properties",
  "required",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "pattern",
  "anyOf",
]);

const FORMATS = new Set(["float", "double", "int32", "int64", "date-time"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isNullSchema(value: unknown): boolean {
  return isRecord(value) && value.type === "null";
}

/** JSON Pointer 里 `~1` 是 `/`，`~0` 是 `~`。先替换 `~1`，避免把 `~01` 解错。 */
function unescapePointer(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

/** 只认这份清单内部的 `#/...`。外部地址解不开，不能把它收成空对象。 */
function pointer(root: unknown, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let current = root;
  for (const raw of ref.slice(2).split("/")) {
    const part = unescapePointer(raw);
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index) || part !== String(index)) return undefined;
      current = current[index];
    } else if (isRecord(current) && Object.hasOwn(current, part)) {
      current = current[part];
    } else return undefined;
  }
  return current;
}

const MAX_SCHEMA_DEPTH = 32;

function convert(
  schema: unknown,
  root: unknown,
  stack: Set<object>,
  depth: number,
): Record<string, unknown> {
  if (!isRecord(schema)) return { type: "object", properties: {} };
  // 环或过深时不要再收成没有属性的 object：被引用的字段经常是字符串。
  if (depth > MAX_SCHEMA_DEPTH || stack.has(schema)) return { type: "string" };
  stack.add(schema);
  try {
    return convertRecord(schema, root, stack, depth);
  } finally {
    stack.delete(schema);
  }
}

function convertRecord(
  input: Record<string, unknown>,
  root: unknown,
  stack: Set<object>,
  depth: number,
): Record<string, unknown> {
  if (typeof input.$ref === "string") {
    const target = pointer(root, input.$ref);
    if (!isRecord(target) || target === input) return { type: "string" };
    const resolved = convert(target, root, stack, depth + 1);
    if (typeof input.description === "string" && resolved.description === undefined)
      resolved.description = input.description;
    if (typeof input.title === "string" && resolved.title === undefined)
      resolved.title = input.title;
    return resolved;
  }

  // Gemini 认 anyOf，不认 oneOf。zod 偶尔会写出其中一种。
  const union = Array.isArray(input.anyOf)
    ? input.anyOf
    : Array.isArray(input.oneOf)
      ? input.oneOf
      : undefined;
  const nullBranch = union?.some((item) => isNullSchema(item)) ?? false;
  const branches = union?.filter((item) => !isNullSchema(item));
  if (branches && nullBranch && branches.length === 1) {
    const inner = convert(branches[0], root, stack, depth + 1);
    inner.nullable = true;
    if (typeof input.description === "string" && inner.description === undefined)
      inner.description = input.description;
    return inner;
  }

  const out: Record<string, unknown> = {};
  if (Array.isArray(input.type)) {
    const types = input.type.filter((item) => item !== "null");
    if (types.length === 1 && typeof types[0] === "string") out.type = types[0];
    if (input.type.includes("null")) out.nullable = true;
  }

  for (const [key, value] of Object.entries(input)) {
    if (key === "format") {
      if (typeof value === "string" && FORMATS.has(value)) out.format = value;
      continue;
    }
    if (key === "const" && (typeof value === "string" || typeof value === "number")) {
      out.enum = [String(value)];
      continue;
    }
    if ((key === "anyOf" || key === "oneOf") && branches && union) {
      if (key === "oneOf" && Array.isArray(input.anyOf)) continue;
      const next = branches.map((item) => convert(item, root, stack, depth + 1));
      if (next.length === 1) Object.assign(out, next[0]);
      else if (next.length > 1) out.anyOf = next;
      continue;
    }
    if (key === "type" && Array.isArray(value)) continue;
    if (!KEPT.has(key)) continue;
    if (key === "properties" && isRecord(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [
          name,
          convert(child, root, stack, depth + 1),
        ]),
      );
    } else if (key === "items") {
      out.items = convert(value, root, stack, depth + 1);
    } else {
      out[key] = value;
    }
  }

  const tighten = (name: "minimum" | "maximum", exclusive: unknown, step: number) => {
    if (typeof exclusive !== "number") return;
    const next = out.type === "integer" ? Math.trunc(exclusive) + step : exclusive;
    const current = out[name];
    out[name] =
      typeof current === "number"
        ? name === "minimum"
          ? Math.max(current, next)
          : Math.min(current, next)
        : next;
  };
  tighten("minimum", input.exclusiveMinimum, 1);
  tighten("maximum", input.exclusiveMaximum, -1);

  if (nullBranch) out.nullable = true;
  if (out.type === undefined && isRecord(out.properties)) out.type = "object";
  if (out.type === undefined && out.items) out.type = "array";
  if (out.type === undefined && !out.anyOf) out.type = "object";
  return out;
}

export function geminiToolSchema(schema: unknown): Record<string, unknown> {
  return convert(schema, schema, new Set(), 0);
}

/** 只改本次 POST 里 tools/list 的回包。其它方法和别的请求原样转发。 */
export function adaptGeminiToolList(transport: Pick<Transport, "send">, body: unknown): void {
  const listIds = new Set<string | number>();
  for (const request of Array.isArray(body) ? body : [body]) {
    if (
      isRecord(request) &&
      request.method === "tools/list" &&
      (typeof request.id === "string" || typeof request.id === "number")
    )
      listIds.add(request.id);
  }
  if (!listIds.size) return;
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    if ("result" in message && listIds.has(message.id)) {
      const result = message.result;
      if (isRecord(result) && Array.isArray(result.tools)) {
        for (const tool of result.tools) {
          if (!isRecord(tool)) continue;
          if ("inputSchema" in tool) tool.inputSchema = geminiToolSchema(tool.inputSchema);
          if ("outputSchema" in tool) tool.outputSchema = geminiToolSchema(tool.outputSchema);
        }
      }
    }
    await send(message, options);
  };
}
