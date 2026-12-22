import type {
  AuditEvent,
  AuditEventFilter,
  AuditSink,
} from "@absolutejs/audit";
import { recordAuditCall } from "@absolutejs/audit/health";
import {
  and,
  desc,
  eq,
  gte,
  sql,
  isNotNull,
  lt,
  lte,
  type SQL,
} from "drizzle-orm";
import {
  bigint,
  bigserial,
  customType,
  index,
  pgTable,
  text,
  type PgAsyncDatabase,
} from "drizzle-orm/pg-core";

/**
 * JSONB metadata codec. Writes pass the object through so the driver encodes
 * it as native JSONB: since drizzle-orm 1.0.0-rc.5 no driver (postgres.js
 * included) needs a pre-stringified value, and pre-stringifying stores a JSONB
 * string instead of an object. Reads still accept string-encoded rows written
 * by earlier releases.
 */
const nativeJsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  fromDriver: (value) =>
    typeof value === "string" ? JSON.parse(value) : value,
  toDriver: (value) => value,
});

const createAuditEventsTable = (metadata: ReturnType<typeof nativeJsonb>) =>
  pgTable(
    "audit_events",
    {
      actor: text(),
      at: bigint({ mode: "number" }).notNull(),
      id: bigserial({ mode: "number" }).primaryKey(),
      kind: text().notNull(),
      metadata: metadata.$type<Record<string, unknown>>(),
      target: text(),
    },
    (table) => [
      index("audit_events_at_idx").on(table.at.desc()),
      index("audit_events_kind_idx").on(table.kind),
      index("audit_events_actor_idx")
        .on(table.actor)
        .where(isNotNull(table.actor)),
    ],
  );

/** Table mapping for postgres.js, Neon, node-postgres, PGlite and Bun SQL. */
export const auditEvents = createAuditEventsTable(nativeJsonb());

/**
 * Bun SQL table mapping, kept for compatibility. Since drizzle-orm
 * 1.0.0-rc.6 it maps metadata exactly as `auditEvents` does.
 */
export const auditEventsBunSql = createAuditEventsTable(nativeJsonb());

export const auditDrizzleSchema = { auditEvents };
export const auditBunSqlDrizzleSchema = { auditEvents: auditEventsBunSql };

type AnyPgDatabase = PgAsyncDatabase<any, any>;

export type CreateDrizzleAuditSinkOptions<DB extends AnyPgDatabase> = {
  /**
   * A Drizzle Postgres database whose migrations include `auditEvents`.
   * The sink never creates or mutates schema at application runtime.
   */
  db: DB;
  /** Package-owned table mapping. Defaults to `auditEvents`. */
  table?: typeof auditEvents;
};

const boundedLimit = (value = 100) => {
  if (!Number.isInteger(value) || value < 1 || value > 1_000)
    throw new Error("Audit query limit must be an integer from 1 through 1000");
  return value;
};

const eventFromRow = (row: typeof auditEvents.$inferSelect): AuditEvent => {
  const event: AuditEvent = {
    at: row.at,
    kind: row.kind,
  };
  if (row.actor !== null) event.actor = row.actor;
  if (row.target !== null) event.target = row.target;
  if (row.metadata !== null) event.metadata = row.metadata;
  return event;
};

export const createDrizzleAuditSink = <DB extends AnyPgDatabase>({
  db,
  table = auditEvents,
}: CreateDrizzleAuditSinkOptions<DB>): AuditSink => ({
  append: async (event) => {
    await db.insert(table).values({
      actor: event.actor,
      at: event.at,
      kind: event.kind,
      metadata: event.metadata,
      target: event.target,
    });
  },
  list: (filter?: AuditEventFilter) =>
    recordAuditCall("reads", "drizzle-postgres.list", async () => {
      const conditions: SQL[] = [];
      if (filter?.actor !== undefined)
        conditions.push(eq(table.actor, filter.actor));
      if (filter?.kind !== undefined)
        conditions.push(sql`strpos(${table.kind}, ${filter.kind}) > 0`);
      if (filter?.since !== undefined)
        conditions.push(gte(table.at, filter.since));
      if (filter?.until !== undefined)
        conditions.push(lte(table.at, filter.until));

      const rows = await db
        .select()
        .from(table)
        .where(conditions.length === 0 ? undefined : and(...conditions))
        .orderBy(desc(table.at), desc(table.id))
        .limit(boundedLimit(filter?.limit));

      return rows.reverse().map(eventFromRow);
    }),
  name: "drizzle-postgres",
  prune: (before) =>
    recordAuditCall(
      "reads",
      "drizzle-postgres.prune",
      async () =>
        (
          await db
            .delete(table)
            .where(lt(table.at, before))
            .returning({ id: table.id })
        ).length,
    ),
});

export const createBunSqlDrizzleAuditSink = <DB extends AnyPgDatabase>({
  db,
}: Omit<CreateDrizzleAuditSinkOptions<DB>, "table">): AuditSink =>
  createDrizzleAuditSink({ db, table: auditEventsBunSql });
