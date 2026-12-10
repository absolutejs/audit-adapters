import { expect, test } from "bun:test";
import type { PgTable } from "drizzle-orm/pg-core";
import { getTableName } from "drizzle-orm";
import {
  auditBunSqlDrizzleSchema,
  auditDrizzleSchema,
  auditEvents,
  auditEventsBunSql,
} from "../src";

// Typecheck-level guard: these assignments fail `tsc --noEmit` when the
// exported tables are built against a drizzle-orm whose table config differs
// from the installed one (rc.5 added the required `isAlias` field).
const tables: PgTable[] = [
  auditEvents,
  auditEventsBunSql,
  auditDrizzleSchema.auditEvents,
  auditBunSqlDrizzleSchema.auditEvents,
];

test("exported tables are drizzle-orm PgTables", () => {
  expect(tables.map((table) => getTableName(table))).toEqual([
    "audit_events",
    "audit_events",
    "audit_events",
    "audit_events",
  ]);
});
