import { afterAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import {
  AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE,
  AUDIT_POSTGRES_MIGRATIONS,
  assertOrderedMigrations,
  auditPostgresMigrationPlan,
  getAuditPostgresSchemaSql,
  runAuditPostgresMigrations,
} from "../src";

describe("audit Postgres migrations", () => {
  test("returns deterministic package-owned schema SQL", () => {
    const first = getAuditPostgresSchemaSql();
    const second = getAuditPostgresSchemaSql();

    expect(first).toBe(second);
    expect(first).toContain("CREATE TABLE IF NOT EXISTS audit_events");
    expect(first).toContain("CREATE INDEX IF NOT EXISTS audit_events_at_idx");
    expect(first).toContain("CREATE INDEX IF NOT EXISTS audit_events_kind_idx");
    expect(first).toContain(
      "CREATE INDEX IF NOT EXISTS audit_events_actor_idx",
    );
    expect(auditPostgresMigrationPlan()).toEqual([
      {
        digest:
          "f4d7dd981c4bbdcac48027c4cd315cd25507e6318b01de682845caca9cb70c10",
        id: "0001_init",
        sql: first,
      },
    ]);
  });

  test("runs the journaled migration through an injected client without owning it", async () => {
    const queries: string[] = [];
    const client = {
      query: (sql: string) => {
        queries.push(sql);
        return Promise.resolve({ rows: [] });
      },
    };

    await runAuditPostgresMigrations({ client });
    await runAuditPostgresMigrations({ client });

    // Per run: the journal, the check for migrations this version doesn't
    // know, then each migration in order.
    expect(queries).toHaveLength(6);
    expect(queries[0]).toContain(
      `CREATE TABLE IF NOT EXISTS ${AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE}`,
    );
    expect(queries[1]).toContain("which this version doesn''t know");
    expect(queries[1]).toContain("ARRAY['0001_init']");
    expect(queries[2]).toContain("pg_advisory_xact_lock");
    expect(queries[2]).toContain("0001_init");
    expect(queries[2]).toContain(auditPostgresMigrationPlan()[0]!.digest);
    expect(queries[2]).toContain(getAuditPostgresSchemaSql());
    expect(queries.slice(3)).toEqual(queries.slice(0, 3));
  });

  test("the shipped baseline keeps the digest databases recorded", () => {
    // 0.1.4 journals hold this digest; changing 0001's text would stop them.
    expect(AUDIT_POSTGRES_MIGRATIONS.map(({ id }) => id)).toEqual([
      "0001_init",
    ]);
    expect(auditPostgresMigrationPlan()[0]!.digest).toBe(
      "f4d7dd981c4bbdcac48027c4cd315cd25507e6318b01de682845caca9cb70c10",
    );
  });

  test("migrations are numbered from 0001, in order, without gaps", () => {
    expect(() =>
      assertOrderedMigrations([{ id: "0001_init" }, { id: "0002_add_source" }]),
    ).not.toThrow();
    expect(() =>
      assertOrderedMigrations([{ id: "0001_init" }, { id: "0003_skip" }]),
    ).toThrow(/out of order; expected number 0002/);
    expect(() =>
      assertOrderedMigrations([{ id: "0002_first" }, { id: "0001_init" }]),
    ).toThrow(/out of order/);
    expect(() => assertOrderedMigrations([{ id: "1_init" }])).toThrow(
      /four digits/,
    );
    expect(() => assertOrderedMigrations([{ id: "0001_Init" }])).toThrow(
      /lowercase name/,
    );
  });

  test("a later migration runs only after the one before it", () => {
    const evolved = [
      ...AUDIT_POSTGRES_MIGRATIONS,
      {
        id: "0002_add_source",
        sql: (table: string) => `ALTER TABLE ${table} ADD COLUMN source text;`,
      },
    ];
    const queries: string[] = [];
    const client = {
      query: (sql: string) => {
        queries.push(sql);
        return Promise.resolve();
      },
    };

    return runAuditPostgresMigrations({ client, migrations: evolved }).then(
      () => {
        expect(queries).toHaveLength(4);
        expect(queries[1]).toContain("ARRAY['0001_init', '0002_add_source']");
        expect(queries[2]).not.toContain("needs");
        expect(queries[3]).toContain("needs 0001_init first");
        expect(queries[3]).toContain("ADD COLUMN source text");
      },
    );
  });

  test("rejects unsafe custom table identifiers", async () => {
    expect(() =>
      getAuditPostgresSchemaSql({ table: "events; DROP TABLE users" }),
    ).toThrow(/invalid table name/);

    await expect(
      runAuditPostgresMigrations({
        client: { query: () => Promise.resolve() },
        table: "events-with-punctuation",
      }),
    ).rejects.toThrow(/invalid table name/);

    expect(() =>
      getAuditPostgresSchemaSql({ table: `events_${"a".repeat(54)}` }),
    ).toThrow(/at most 53 characters/);
  });
});

const PG_URL = process.env.AUDIT_PG_TEST_URL;
const integrationSql =
  PG_URL === undefined ? undefined : postgres(PG_URL, { max: 8 });
const INTEGRATION_TABLE = `t_audit_migration_${Date.now()}`;

const evolvedTables: string[] = [];

afterAll(async () => {
  if (integrationSql === undefined) return;
  for (const table of [INTEGRATION_TABLE, ...evolvedTables]) {
    await integrationSql.unsafe(`DROP TABLE IF EXISTS ${table}`);
    await integrationSql`
      DELETE FROM audit_postgres_migrations
      WHERE table_name = ${table}
    `;
  }
  await integrationSql.end();
});

describe.skipIf(PG_URL === undefined)(
  "audit Postgres migrations — real PostgreSQL",
  () => {
    test("creates, journals, adopts, and verifies the schema concurrently", async () => {
      if (integrationSql === undefined)
        throw new Error("AUDIT_PG_TEST_URL is required");

      const client = {
        query: (text: string) => integrationSql.unsafe(text),
      };
      await Promise.all(
        Array.from({ length: 8 }, () =>
          runAuditPostgresMigrations({
            client,
            table: INTEGRATION_TABLE,
          }),
        ),
      );

      const tables = await integrationSql<{ name: string }[]>`
        SELECT to_regclass(${INTEGRATION_TABLE})::text AS name
      `;
      expect(tables[0]?.name).toBe(INTEGRATION_TABLE);

      const indexes = await integrationSql<{ indexname: string }[]>`
        SELECT indexname
        FROM pg_indexes
        WHERE tablename = ${INTEGRATION_TABLE}
      `;
      expect(indexes.map(({ indexname }) => indexname).sort()).toEqual([
        `${INTEGRATION_TABLE}_actor_idx`,
        `${INTEGRATION_TABLE}_at_idx`,
        `${INTEGRATION_TABLE}_kind_idx`,
        `${INTEGRATION_TABLE}_pkey`,
      ]);

      const journal = await integrationSql<
        {
          digest: string;
          id: string;
          table_name: string;
        }[]
      >`
        SELECT table_name, id, digest
        FROM audit_postgres_migrations
        WHERE table_name = ${INTEGRATION_TABLE}
      `;
      expect(Array.from(journal)).toEqual([
        {
          digest: auditPostgresMigrationPlan({
            table: INTEGRATION_TABLE,
          })[0]!.digest,
          id: "0001_init",
          table_name: INTEGRATION_TABLE,
        },
      ]);

      await integrationSql`
        UPDATE audit_postgres_migrations
        SET digest = 'tampered'
        WHERE table_name = ${INTEGRATION_TABLE}
          AND id = '0001_init'
      `;
      await expect(
        runAuditPostgresMigrations({
          client,
          table: INTEGRATION_TABLE,
        }),
      ).rejects.toThrow(/changed after it was applied/);
    });

    test("evolves in order, destructively, once; an older version then refuses", async () => {
      if (integrationSql === undefined)
        throw new Error("AUDIT_PG_TEST_URL is required");
      const table = `${INTEGRATION_TABLE}_evolve`;
      evolvedTables.push(table);
      const client = { query: (text: string) => integrationSql.unsafe(text) };
      await runAuditPostgresMigrations({ client, table });
      await integrationSql.unsafe(
        `INSERT INTO ${table} (at, kind, actor) VALUES (1, 'login', 'ana')`,
      );

      // Not idempotent on purpose: it would fail a second time.
      const evolved = [
        ...AUDIT_POSTGRES_MIGRATIONS,
        {
          id: "0002_actor_to_subject",
          sql: (name: string) =>
            `ALTER TABLE ${name} RENAME COLUMN actor TO subject; DROP INDEX ${name}_actor_idx;`,
        },
      ];
      await Promise.all(
        Array.from({ length: 4 }, () =>
          runAuditPostgresMigrations({ client, migrations: evolved, table }),
        ),
      );
      await runAuditPostgresMigrations({ client, migrations: evolved, table });
      const rows = await integrationSql.unsafe<{ subject: string }[]>(
        `SELECT subject FROM ${table}`,
      );
      expect(rows.map(({ subject }) => subject)).toEqual(["ana"]);
      const journal = await integrationSql<{ id: string }[]>`
        SELECT id FROM audit_postgres_migrations
        WHERE table_name = ${table} ORDER BY id
      `;
      expect(journal.map(({ id }) => id)).toEqual([
        "0001_init",
        "0002_actor_to_subject",
      ]);

      // This version doesn't know 0002: it stops rather than run against it.
      await expect(
        runAuditPostgresMigrations({ client, table }),
      ).rejects.toThrow(
        /0002_actor_to_subject, which this version doesn't know/,
      );
    });
  },
);
