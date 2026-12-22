import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  clearAuditHealthLog,
  createAuditHealthChecks,
} from "@absolutejs/audit/health";
import postgres from "postgres";
import { createPostgresAuditSink } from "../src/index";

const PG_URL = process.env.AUDIT_PG_TEST_URL;
const sql = postgres(PG_URL ?? "postgresql://unconfigured", { max: 2 });
const TABLE = `t_audit_health_${Date.now()}`;

afterEach(() => clearAuditHealthLog());
afterAll(async () => {
  if (PG_URL === undefined) return;
  await sql.unsafe(`DROP TABLE IF EXISTS ${TABLE}`);
  await sql`DELETE FROM audit_postgres_migrations WHERE table_name = ${TABLE}`.catch(
    () => undefined,
  );
  await sql.end();
});

const reads = async () => {
  const check = createAuditHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === "audit_reads",
  );
  return check?.check();
};

describe.skipIf(PG_URL === undefined)("audit-postgres health", () => {
  test("list and prune reach audit_reads, a missing table at once", async () => {
    const sink = createPostgresAuditSink({ sql, table: TABLE });
    await sink.list?.();
    expect((await reads())?.status).toBe("pass");
    const unready = createPostgresAuditSink({
      ensureSchema: false,
      sql,
      table: `${TABLE}_missing`,
    });
    await expect(unready.list?.()).rejects.toThrow();
    const result = await reads();
    expect(result?.status).toBe("fail");
    expect(result?.message).toBe(
      "Reading the audit trail failed: its tables are missing or out of date",
    );
  });

  test("a stored row whose metadata isn't JSON says invalid", async () => {
    const sink = createPostgresAuditSink({ sql, table: TABLE });
    await sink.append({ at: 1, kind: "x", metadata: { a: 1 } });
    await sql.unsafe(
      `ALTER TABLE ${TABLE} ALTER COLUMN metadata TYPE text USING '{broken'`,
    );
    await expect(sink.list?.()).rejects.toThrow(
      "Stored audit metadata can't be parsed",
    );
  });
});
