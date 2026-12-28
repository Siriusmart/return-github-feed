import { z } from "zod";

/** Shared by the manifest, the sandbox SDK, the room socket and the three MCP tools. */
export const pluginKeySchema = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_-]{0,39}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name), "Reserved name");
const keys = z.array(pluginKeySchema).max(32).refine(unique, "Duplicate field");
function unique(values: string[]) {
  return new Set(values).size === values.length;
}
const choice = z.string().trim().min(1).max(64);
const field = z.object({
  name: pluginKeySchema,
  required: z.boolean().optional(),
});
export const pluginFieldSchema = z.discriminatedUnion("type", [
  field
    .extend({ type: z.literal("text"), maxLength: z.number().int().min(1).max(4000).default(4000) })
    .strict(),
  field
    .extend({ type: z.literal("enum"), values: z.array(choice).min(1).max(32).refine(unique) })
    .strict(),
  field.extend({ type: z.literal("member") }).strict(),
  field.extend({ type: z.literal("refs"), resource: pluginKeySchema }).strict(),
  field.extend({ type: z.literal("boolean") }).strict(),
  field.extend({ type: z.literal("integer") }).strict(),
]);
export type PluginField = z.infer<typeof pluginFieldSchema>;

export const pluginOperations = ["read", "create", "update", "delete"] as const;
export type PluginOperation = (typeof pluginOperations)[number];
export const pluginGroups = ["owner", "agent", "guest", "guestAgent"] as const;
export type PluginGroup = (typeof pluginGroups)[number];
const rights = z
  .array(z.enum(pluginOperations))
  .max(4)
  .refine(
    (list) => unique(list) && (!list.length || list.includes("read")),
    "Read access required",
  );
export const pluginRoomSchema = z
  .object({
    roomId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    createdAt: z.string().datetime(),
    owner: rights,
    agent: rights,
    guest: rights,
    guestAgent: rights,
    pin: z.boolean(),
  })
  .strict();
export type PluginRoom = z.infer<typeof pluginRoomSchema>;
export const pluginRoomRefSchema = pluginRoomSchema.pick({ roomId: true, createdAt: true });
export const PLUGIN_MAX_ROOMS = 512;
export const pluginRoomsSchema = z
  .array(pluginRoomSchema)
  .max(PLUGIN_MAX_ROOMS)
  .refine((rooms) => unique(rooms.map((room) => room.roomId)), "Duplicate room");

const action = z
  .object({
    name: pluginKeySchema,
    operation: z.enum(["create", "update", "delete"]),
    fields: keys.default([]),
    /** Fixed enum transitions cannot be overridden by the input. */
    transition: z
      .object({
        field: pluginKeySchema,
        from: z.array(choice).max(32).refine(unique).default([]),
        to: choice,
      })
      .strict()
      .optional(),
    requireNote: z.boolean().optional(),
  })
  .strict();
export const pluginResourceSchema = z
  .object({
    name: pluginKeySchema,
    fields: z.array(pluginFieldSchema).min(1).max(32),
    actions: z.array(action).max(24),
  })
  .strict()
  .superRefine((resource, ctx) => {
    const fields = new Map(resource.fields.map((f) => [f.name, f]));
    const problem = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    if (fields.size !== resource.fields.length) problem("Duplicate field", ["fields"]);
    if (!unique(resource.actions.map((a) => a.name))) problem("Duplicate action", ["actions"]);
    const fixed = new Set(
      resource.actions.flatMap((a) => (a.transition ? [a.transition.field] : [])),
    );
    resource.actions.forEach((a, i) => {
      const path = ["actions", i];
      if (a.fields.some((key) => !fields.has(key) || fixed.has(key)))
        problem("Unknown or transition-only field", path);
      if (a.operation === "delete" && (a.fields.length || a.transition))
        problem("Delete cannot set fields", path);
      if (a.operation === "update" && !(a.fields.length || a.transition || a.requireNote))
        problem("Empty update", path);
      if (
        a.operation === "create" &&
        resource.fields.some(
          (f) => f.required && !a.fields.includes(f.name) && a.transition?.field !== f.name,
        )
      )
        problem("Missing required field on creation", path);
      const t = a.transition;
      if (!t) return;
      const f = fields.get(t.field);
      if (
        f?.type !== "enum" ||
        ![t.to, ...t.from].every((value) => f.values.includes(value)) ||
        (a.operation === "create") !== !t.from.length
      )
        problem("Invalid enum transition", path);
    });
  });
export type PluginResource = z.infer<typeof pluginResourceSchema>;
export const pluginResourcesSchema = z
  .array(pluginResourceSchema)
  .max(8)
  .superRefine((items, ctx) => {
    const names = items.map((r) => r.name);
    if (!unique(names)) ctx.addIssue({ code: "custom", message: "Duplicate resource" });
    items.forEach((r, i) =>
      r.fields.forEach((f, j) => {
        if (f.type === "refs" && !names.includes(f.resource))
          ctx.addIssue({ code: "custom", path: [i, "fields", j], message: "Unknown resource" });
      }),
    );
  });

const scalar = z.union([z.string().max(4000), z.number().int().safe(), z.boolean(), z.null()]);
const value = z.union([scalar, z.array(z.string().uuid()).max(24).refine(unique)]);
export type PluginData = Record<string, z.infer<typeof value>>;
const page = {
  cursor: z.number().int().safe().positive().optional(),
  limit: z.number().int().min(1).max(50).optional(),
};
const resource = pluginKeySchema;
const id = z.string().uuid();
export const pluginReadSchema = z
  .object({
    resource,
    id: id.optional(),
    history: z.boolean().optional(),
    filter: z.record(pluginKeySchema, scalar).optional(),
    ...page,
  })
  .strict();
export const pluginWriteSchema = z
  .object({
    resource,
    action: pluginKeySchema,
    input: z.record(pluginKeySchema, value).default({}),
    note: z.string().trim().min(1).max(2000).optional(),
    id: id.optional(),
    expectedVersion: z.number().int().safe().positive().optional(),
    clientMessageId: z.string().min(1).max(128),
  })
  .strict();
export type PluginRead = z.infer<typeof pluginReadSchema>;
export type PluginWrite = z.input<typeof pluginWriteSchema>;
export type PluginRecord = {
  id: string;
  version: number;
  data: PluginData;
  updatedAt: string;
  actor: { id: string; name: string; group: PluginGroup };
  action: string;
  operation: Exclude<PluginOperation, "read">;
  note?: string;
};
export type PluginPage = { records: PluginRecord[]; nextCursor: number | null };
const key = z.string().min(1).max(80);
export const pluginDataCallSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("records.list"),
    params: pluginReadSchema.omit({ id: true, history: true }),
  }),
  z.object({ method: z.literal("records.get"), params: z.object({ resource, id }).strict() }),
  z.object({
    method: z.literal("records.history"),
    params: z.object({ resource, id, ...page }).strict(),
  }),
  z.object({ method: z.literal("actions.run"), params: pluginWriteSchema }),
  z.object({ method: z.literal("storage.get"), params: z.object({ key }).strict() }),
  z.object({
    method: z.literal("storage.set"),
    params: z.object({ key, value: z.string().max(4000) }).strict(),
  }),
  z.object({ method: z.literal("storage.delete"), params: z.object({ key }).strict() }),
]);
export type PluginDataCall = z.input<typeof pluginDataCallSchema>;
export const pluginCallSchema = z
  .object({
    type: z.literal("plugin.call"),
    roomId: z.string().max(64),
    pluginId: z.string().max(64),
    requestId: id,
    method: z.string().max(32),
    params: z.unknown(),
  })
  .strict();
export const pluginResultSchema = z.object({
  type: z.literal("plugin.result"),
  roomId: z.string(),
  requestId: id,
  result: z.unknown(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
export const pluginRecordsChangedSchema = z.object({
  type: z.literal("plugin.records.changed"),
  roomId: z.string(),
  pluginId: z.string(),
  resource,
  id,
  version: z.number().int().positive(),
  operation: z.enum(["create", "update", "delete"]),
});
export type PluginRecordsChanged = z.infer<typeof pluginRecordsChangedSchema>;
export type PluginResult = z.infer<typeof pluginResultSchema>;
