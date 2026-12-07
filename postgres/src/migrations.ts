import { createHash } from "node:crypto";

const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_TABLE_IDENTIFIER_LENGTH = 53;

export const AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE =
  "audit_postgres_migrations";

export type AuditPostgresMigration = {
  digest: string;
  id: string;
  sql: string;
};

export type AuditPostgresMigrationClient = {
  query: (sql: string) => PromiseLike<unknown>;
};

export type AuditPostgresSchemaOptions = {
  /** Table name. Defaults to `audit_events`. */
  table?: string;
};

export type RunAuditPostgresMigrationsOptions = AuditPostgresSchemaOptions & {
  /**
   * An injected PostgreSQL client. The runner does not create, close, or
   * otherwise take ownership of it.
   */
  client: AuditPostgresMigrationClient;
};

const validatedTable = (table = "audit_events") => {
  if (!IDENTIFIER.test(table) || table.length > MAX_TABLE_IDENTIFIER_LENGTH) {
    throw new Error(
      `[audit-postgres] invalid table name "${table}"; must match ${IDENTIFIER.source} and be at most ${MAX_TABLE_IDENTIFIER_LENGTH} characters`,
    );
  }
  return table;
};

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const sqlLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * Return the package-owned, idempotent PostgreSQL schema migration.
 *
 * The result is deterministic for a given validated table name so deployment
 * tooling can apply the adapter schema without importing it into an
 * application-owned Drizzle schema.
 */
export const getAuditPostgresSchemaSql = (
  options: AuditPostgresSchemaOptions = {},
) => {
  const table = validatedTable(options.table);
  return `
			CREATE TABLE IF NOT EXISTS ${table} (
				id bigserial PRIMARY KEY,
				at bigint NOT NULL,
				kind text NOT NULL,
				actor text,
				target text,
				metadata jsonb
			);
			CREATE INDEX IF NOT EXISTS ${table}_at_idx ON ${table} (at DESC);
			CREATE INDEX IF NOT EXISTS ${table}_kind_idx ON ${table} (kind);
			CREATE INDEX IF NOT EXISTS ${table}_actor_idx ON ${table} (actor) WHERE actor IS NOT NULL;
		`;
};

/**
 * The package's schema history, oldest first. Each entry is applied once per
 * table, in order, and recorded in the journal with the digest of its SQL.
 *
 * To change the schema, append a migration with the next number. Never edit
 * or reorder one that has shipped: a database that already applied it
 * refuses to run when its digest changes. A later migration may be
 * destructive (drop a column, rewrite rows): it runs exactly once, after
 * every earlier one, so it need not be idempotent.
 */
export type AuditPostgresMigrationDefinition = {
  id: string;
  sql: (table: string) => string;
};

const MIGRATION_ID = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*$/;

export const AUDIT_POSTGRES_MIGRATIONS: readonly AuditPostgresMigrationDefinition[] =
  [
    {
      id: "0001_init",
      // Shipped in 0.1.4: databases record this exact text's digest.
      sql: (table) => getAuditPostgresSchemaSql({ table }),
    },
  ];

/* Numbered from 0001 with no gaps or repeats, so "applied in order" has one
 * meaning everywhere the list is read. */
export const assertOrderedMigrations = (
  migrations: readonly Pick<AuditPostgresMigrationDefinition, "id">[],
) => {
  migrations.forEach(({ id }, index) => {
    const number = MIGRATION_ID.exec(id)?.[1];
    if (number === undefined)
      throw new Error(
        `[audit-postgres] migration id "${id}" must be four digits, an underscore and a lowercase name`,
      );
    if (Number(number) !== index + 1)
      throw new Error(
        `[audit-postgres] migration "${id}" is out of order; expected number ${String(index + 1).padStart(4, "0")}`,
      );
  });
};

export const auditPostgresMigrationPlan = (
  options: AuditPostgresSchemaOptions = {},
  migrations: readonly AuditPostgresMigrationDefinition[] = AUDIT_POSTGRES_MIGRATIONS,
): AuditPostgresMigration[] => {
  const table = validatedTable(options.table);
  assertOrderedMigrations(migrations);

  return migrations.map(({ id, sql: render }) => {
    const sql = render(table);

    return { digest: digest(sql), id, sql };
  });
};

const journalSql = `
  DO $audit_postgres_journal$
  BEGIN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('@absolutejs/audit-postgres:journal', 0)
    );
    EXECUTE $audit_postgres_journal_schema$
      CREATE TABLE IF NOT EXISTS ${AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE} (
        table_name text NOT NULL,
        id text NOT NULL,
        digest text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (table_name, id)
      )
    $audit_postgres_journal_schema$;
  END
  $audit_postgres_journal$
`;

/* A database that recorded a migration this package doesn't have was
 * migrated by a newer version: running an older one against it could undo
 * or misread that schema, so it stops instead. */
const knownMigrationsSql = (table: string, plan: AuditPostgresMigration[]) => `
  DO $audit_postgres_known$
  DECLARE
    unknown_id text;
  BEGIN
    SELECT id
      INTO unknown_id
      FROM ${AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE}
      WHERE table_name = ${sqlLiteral(table)}
        AND id <> ALL (ARRAY[${plan.map(({ id }) => sqlLiteral(id)).join(", ")}]::text[])
      ORDER BY id
      LIMIT 1;

    IF unknown_id IS NOT NULL THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '55000',
          MESSAGE = format(
            ${sqlLiteral(`[audit-postgres] ${table} has migration %s, which this version doesn't know; it was migrated by a newer @absolutejs/audit-postgres`)},
            unknown_id
          );
    END IF;
  END
  $audit_postgres_known$
`;

const applyMigrationSql = (
  table: string,
  migration: AuditPostgresMigration,
  previous: AuditPostgresMigration | undefined,
) => `
  DO $audit_postgres_migration$
  DECLARE
    recorded_digest text;
  BEGIN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(${sqlLiteral(`@absolutejs/audit-postgres:${table}`)}, 0)
    );

    SELECT digest
      INTO recorded_digest
      FROM ${AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE}
      WHERE table_name = ${sqlLiteral(table)}
        AND id = ${sqlLiteral(migration.id)}
      FOR UPDATE;

    IF recorded_digest IS NULL THEN${
      previous === undefined
        ? ""
        : `
      IF NOT EXISTS (
        SELECT 1
          FROM ${AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE}
          WHERE table_name = ${sqlLiteral(table)}
            AND id = ${sqlLiteral(previous.id)}
      ) THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '55000',
            MESSAGE = ${sqlLiteral(
              `[audit-postgres] migration ${migration.id} for ${table} needs ${previous.id} first`,
            )};
      END IF;`
    }
      EXECUTE $audit_postgres_schema$${migration.sql}$audit_postgres_schema$;
      INSERT INTO ${AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE}
        (table_name, id, digest)
      VALUES (
        ${sqlLiteral(table)},
        ${sqlLiteral(migration.id)},
        ${sqlLiteral(migration.digest)}
      );
    ELSIF recorded_digest <> ${sqlLiteral(migration.digest)} THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23000',
          MESSAGE = ${sqlLiteral(
            `[audit-postgres] migration ${migration.id} for ${table} changed after it was applied`,
          )};
    END IF;
  END
  $audit_postgres_migration$
`;

/**
 * Apply the package-owned schema through an injected PostgreSQL client:
 * every migration the journal doesn't record, in order, each in its own
 * transaction under a per-table advisory lock. A database migrated by a
 * newer version, or one whose recorded SQL changed, stops the run.
 *
 * The caller retains client lifecycle ownership.
 */
export const runAuditPostgresMigrations = async ({
  client,
  migrations,
  table,
}: RunAuditPostgresMigrationsOptions & {
  /** @internal Tests evolve the schema with their own history. */
  migrations?: readonly AuditPostgresMigrationDefinition[];
}): Promise<void> => {
  const validated = validatedTable(table);
  const plan = auditPostgresMigrationPlan({ table: validated }, migrations);
  await client.query(journalSql);
  await client.query(knownMigrationsSql(validated, plan));

  for (const [index, migration] of plan.entries()) {
    await client.query(
      applyMigrationSql(validated, migration, plan[index - 1]),
    );
  }
};
