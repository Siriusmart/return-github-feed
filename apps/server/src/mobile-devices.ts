import { createHash, randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import QRCode from "qrcode";
import {
  mobilePairSchema,
  type MobileAccess,
  type MobilePair,
  type MobilePairCode,
} from "@superhive/protocol/mobile";
import { DEVICE_IDLE_MS, DEVICE_MAX_AGE_MS, PAIR_TICKET_TTL_MS } from "./owner-devices.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Row = { id: string; scope: string; name: string | null; expires: number; seen: number };
export type MobileDevice = MobilePair & { id: string };

export function mobileOrigin(address: string | undefined) {
  try {
    const url = new URL(address ?? "");
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

// 独立命名空间。手机票和会话都不能兑换或解析成房主、访客、Agent 凭据。
// 配对时把署名固定到房间里的成员 ID，删房重建或同名访客不会继承访问权。
export class MobileDevices {
  constructor(
    private db: Database.Database,
    private now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS mobile_devices (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, scope TEXT NOT NULL,
      name TEXT, expires INTEGER NOT NULL, seen INTEGER NOT NULL
    )`);
  }
  issue(scope: MobilePair) {
    const id = randomUUID();
    const ticket = "hmp_" + randomBytes(32).toString("base64url");
    const now = this.now();
    const expires = now + PAIR_TICKET_TTL_MS;
    this.db
      .prepare("DELETE FROM mobile_devices WHERE expires <= ? OR seen <= ?")
      .run(now, now - DEVICE_IDLE_MS);
    this.db
      .prepare("INSERT INTO mobile_devices(id,digest,scope,expires,seen) VALUES(?,?,?,?,?)")
      .run(id, hash(ticket), JSON.stringify(scope), expires, now);
    return { id, ticket, expiresAt: new Date(expires).toISOString() };
  }
  redeem(ticket: string, name: string) {
    const now = this.now(),
      expires = now + DEVICE_MAX_AGE_MS;
    const token = "hms_" + randomBytes(32).toString("base64url");
    const changed = this.db
      .prepare(
        "UPDATE mobile_devices SET digest=?, name=?, expires=?, seen=? WHERE digest=? AND name IS NULL AND expires>?",
      )
      .run(hash(token), name, expires, now, hash(ticket), now);
    if (!changed.changes) return undefined;
    return { token, expiresAt: new Date(expires).toISOString() };
  }
  resolve(value: string | undefined): MobileDevice | undefined {
    if (!value?.startsWith("hms_")) return;
    const now = this.now();
    const row = this.db
      .prepare(
        "SELECT id, scope, seen FROM mobile_devices WHERE digest=? AND name IS NOT NULL AND expires>? AND seen>?",
      )
      .get(hash(value), now, now - DEVICE_IDLE_MS) as Row | undefined;
    if (!row) return;
    if (now - row.seen >= 60_000)
      this.db.prepare("UPDATE mobile_devices SET seen=? WHERE id=?").run(now, row.id);
    return { id: row.id, ...mobilePairSchema.parse(JSON.parse(row.scope)) };
  }
  list(): Pick<MobileAccess, "devices" | "pending"> {
    const now = this.now();
    const rows = this.db
      .prepare(
        "SELECT id, scope, name, expires FROM mobile_devices WHERE expires>? AND seen>? ORDER BY seen DESC",
      )
      .all(now, now - DEVICE_IDLE_MS) as Row[];
    const devices: MobileAccess["devices"] = [],
      pending: string[] = [];
    for (const row of rows) {
      if (row.name === null) {
        pending.push(row.id);
        continue;
      }
      const scope = mobilePairSchema.parse(JSON.parse(row.scope));
      devices.push({
        id: row.id,
        name: row.name,
        rooms: scope.grants.map((g) => g.roomId),
        canAct: scope.canAct,
        expiresAt: new Date(row.expires).toISOString(),
      });
    }
    return { devices, pending };
  }
  revoke(id: string, pendingOnly = false) {
    this.db
      .prepare("DELETE FROM mobile_devices WHERE id=? AND (?=0 OR name IS NULL)")
      .run(id, Number(pendingOnly));
  }
  revokeAll() {
    return this.db.prepare("DELETE FROM mobile_devices").run().changes;
  }
}

export type MobileAdmin = {
  devices: MobileDevices;
  choices: () => MobileAccess["choices"];
  origin: () => string | null;
};

export function registerMobileAdmin(
  app: FastifyInstance,
  admin: MobileAdmin,
  local: (request: FastifyRequest, reply: FastifyReply) => boolean,
) {
  const { devices } = admin;
  const path = "/api/local/mobile-devices";
  app.get(path, async (request, reply) => {
    if (!local(request, reply)) return reply;
    reply.header("Cache-Control", "no-store");
    return { ...devices.list(), choices: admin.choices(), origin: admin.origin() };
  });
  app.post(path, async (request, reply) => {
    if (!local(request, reply)) return reply;
    reply.header("Cache-Control", "no-store");
    const scope = mobilePairSchema.safeParse(request.body);
    const origin = admin.origin();
    if (!scope.success || !origin) return reply.code(400).send({ code: "MOBILE_PAIR_INVALID" });
    const choices = admin.choices();
    if (
      !scope.data.grants.every((g) =>
        choices.some((c) => c.roomId === g.roomId && c.memberId === g.memberId),
      )
    ) {
      return reply.code(403).send({ code: "MOBILE_MEMBER_CHANGED" });
    }
    const { id, ticket, expiresAt } = devices.issue(scope.data);
    // 放在 fragment，误用浏览器打开也不会把票写进访问日志。
    const code = origin + "/#superhive-mobile=" + ticket;
    const qrDataUrl = await QRCode.toDataURL(code, { margin: 4, width: 300 });
    return { id, expiresAt, code, qrDataUrl } satisfies MobilePairCode;
  });
  app.delete<{ Params: { id: string }; Querystring: { pending?: string } }>(
    path + "/:id",
    async (request, reply) => {
      if (!local(request, reply)) return reply;
      devices.revoke(request.params.id, request.query.pending === "1");
      return reply.code(204).send();
    },
  );
}
