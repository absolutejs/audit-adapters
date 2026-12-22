/**
 * @absolutejs/audit-postgres — Postgres-backed `AuditSink` for
 * `@absolutejs/audit`. Durable, queryable, and uses the same
 * `metadata.__integrity` field for tamper-evidence as the in-memory
 * sink (jsonb round-trip preserves the chain by design).
 *
 * Accepts any `postgres`-style tag-template client. Verified shapes:
 *
 *   - `porsager/postgres` (`postgres('postgres://...')`) — the de facto
 *     2026 Bun-friendly Postgres driver.
 *   - `@neondatabase/serverless` (`neon('postgres://...')`) — exposes
 *     the same tag-template API over HTTP for serverless / Lambda /
 *     Workers contexts where TCP isn't available.
 *
 * The adapter doesn't pull in Drizzle — the surface is small enough
 * (one table, four operations) that a raw tagged-template SQL surface
 * stays readable and avoids dragging a 200KB ORM into the dependency
 * graph of every consumer.
 *
 * Schema (lazy — created on first append; idempotent):
 *
 *   CREATE TABLE IF NOT EXISTS audit_events (
 *     id        bigserial PRIMARY KEY,
 *     at        bigint    NOT NULL,
 *     kind      text      NOT NULL,
 *     actor     text,
 *     target    text,
 *     metadata  jsonb
 *   );
 *   -- (at DESC) is the dominant query pattern (recent-first lists)
 *   CREATE INDEX IF NOT EXISTS audit_events_at_idx       ON audit_events (at DESC);
 *   CREATE INDEX IF NOT EXISTS audit_events_kind_idx     ON audit_events (kind);
 *   CREATE INDEX IF NOT EXISTS audit_events_actor_idx    ON audit_events (actor) WHERE actor IS NOT NULL;
 */
import type {
  AuditEvent,
  AuditEventFilter,
  AuditSink,
} from "@absolutejs/audit";
import { auditFailure, recordAuditCall } from "@absolutejs/audit/health";

export {
  auditBunSqlDrizzleSchema,
  auditDrizzleSchema,
  auditEvents,
  auditEventsBunSql,
  createBunSqlDrizzleAuditSink,
  createDrizzleAuditSink,
  type CreateDrizzleAuditSinkOptions,
} from "./drizzle";
export {
  AUDIT_POSTGRES_MIGRATION_JOURNAL_TABLE,
  AUDIT_POSTGRES_MIGRATIONS,
  assertOrderedMigrations,
  auditPostgresMigrationPlan,
  getAuditPostgresSchemaSql,
  runAuditPostgresMigrations,
  type AuditPostgresMigration,
  type AuditPostgresMigrationClient,
  type AuditPostgresMigrationDefinition,
  type AuditPostgresSchemaOptions,
  type RunAuditPostgresMigrationsOptions,
} from "./migrations";

import {
  auditPostgresMigrationPlan,
  runAuditPostgresMigrations,
} from "./migrations";

/* A stored row that isn't JSON is corrupt data, not a broken database. */
const parseMetadata = (text: string): Record<string, unknown> => {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch (cause) {
    throw auditFailure("invalid", "Stored audit metadata can't be parsed", {
      cause,
    });
  }
};

/**
 * Minimal subset of `postgres`'s `Sql` type the adapter uses. Declaring
 * it locally (rather than `import type { Sql } from 'postgres'`) keeps
 * `postgres` as a truly optional peer — Neon serverless users don't
 * have to install it.
 */
export type PostgresTag = {
  unsafe: (sql: string) => unknown;
};

type ExecutablePostgresTag = {
  <T = unknown>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): PromiseLike<T[]>;
  unsafe: (sql: string) => PromiseLike<unknown[]>;
};

export type CreatePostgresAuditSinkOptions = {
  /**
   * The SQL tag template. Either `postgres('postgres://...')` from
   * `postgres` OR `neon('postgres://...')` from `@neondatabase/serverless`
   * — both implement the same shape.
   */
  sql: PostgresTag;
  /**
   * Table name. Defaults to `'audit_events'`. Validated against
   * `/^[a-zA-Z_][a-zA-Z0-9_]*$/` — any other shape throws to defend
   * against injection (the table name has to be interpolated into the
   * DDL string, not as a parameter).
   */
  table?: string;
  /**
   * Apply the package's migrations (`runAuditPostgresMigrations`) on the
   * first `append` / `list` / `prune`. Default `true`. Set `false` if you
   * run them at deploy time; the adapter then assumes the table exists.
   */
  ensureSchema?: boolean;
};

export const createPostgresAuditSink = (
  options: CreatePostgresAuditSinkOptions,
): AuditSink => {
  if (
    typeof options?.sql !== "function" ||
    typeof (options.sql as unknown as ExecutablePostgresTag).unsafe !==
      "function"
  )
    throw TypeError("Supply a SQL tag with unsafe()");
  const table = options.table ?? "audit_events";
  const sql = options.sql as unknown as ExecutablePostgresTag;
  // An unsafe table name fails here, before any query is built.
  auditPostgresMigrationPlan({ table });
  const shouldEnsureSchema = options.ensureSchema ?? true;

  let schemaReady: Promise<void> | undefined;
  const ensureSchema = (): Promise<void> => {
    if (!shouldEnsureSchema) return Promise.resolve();
    if (schemaReady !== undefined) return schemaReady;
    // Through the journal, like a deploy-time run: every migration this
    // version has, in order, once (migrations.ts).
    schemaReady = runAuditPostgresMigrations({
      client: { query: (text) => sql.unsafe(text) },
      table,
    }).catch((error) => {
      schemaReady = undefined;
      throw error;
    });
    return schemaReady;
  };

  // Build a parametrized WHERE clause from the filter. Returns SQL
  // fragments + binds; the caller assembles a final query string.
  // Done as raw fragments (not postgres-js's fragment helpers) so the
  // adapter works against both postgres-js and Neon's tag template
  // without a divergent path — they both accept positional ${} binds.
  const buildList = async (
    filter?: AuditEventFilter,
  ): Promise<AuditEvent[]> => {
    await ensureSchema();
    // Tag-template-style: every branch is its own templated query.
    // Postgres planner caches the prepared plans so the branching
    // cost is negligible per call. Verbose but type-safe and uses
    // the ${} binds correctly.
    const limit = filter?.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
      throw TypeError("Invalid audit query limit");
    const kind = filter?.kind;
    const actor = filter?.actor;
    const since = filter?.since;
    const until = filter?.until;
    // We narrow to the four most common shapes; less common combos
    // fall through to the full WHERE branch. There's no security
    // concern with adding more branches — the binds are still
    // parametrized everywhere.
    const rows = await sql<{
      at: number | string;
      kind: string;
      actor: string | null;
      target: string | null;
      metadata: unknown;
    }>`
			SELECT at, kind, actor, target, metadata
			FROM (
				SELECT id, at, kind, actor, target, metadata
				FROM ${sql.unsafe(table)}
				WHERE
					(${kind ?? null}::text IS NULL OR strpos(kind, ${kind ?? ""}) > 0)
					AND (${actor ?? null}::text IS NULL OR actor = ${actor ?? null})
					AND (${since ?? null}::bigint IS NULL OR at >= ${since ?? 0})
					AND (${until ?? null}::bigint IS NULL OR at <= ${until ?? 0})
				ORDER BY at DESC, id DESC
				LIMIT ${limit}
			) recent
			ORDER BY at ASC, id ASC
		`;
    // postgres-js returns `bigint` columns as strings under some
    // driver configurations. Normalize to JS number — audit events
    // won't exceed Number.MAX_SAFE_INTEGER for centuries (it's a
    // wall-clock ms).
    return rows.map((row) => {
      const event: AuditEvent = {
        at: typeof row.at === "string" ? Number(row.at) : row.at,
        kind: row.kind,
      };
      if (row.actor !== null) event.actor = row.actor;
      if (row.target !== null) event.target = row.target;
      if (row.metadata !== null) {
        // jsonb may come back as string under some configurations;
        // normalize the same way sync-bus-pg's spill path does.
        event.metadata =
          typeof row.metadata === "string"
            ? parseMetadata(row.metadata)
            : (row.metadata as Record<string, unknown>);
      }
      return event;
    });
  };

  const prune = async (before: number): Promise<number> => {
    await ensureSchema();
    // RETURNING id so the result array length is the deleted
    // count, portably across postgres-js and Neon serverless
    // (their DELETE/UPDATE row-count surfaces differ otherwise).
    const result = await sql<{ id: string }>`
			DELETE FROM ${sql.unsafe(table)}
			WHERE at < ${before}
			RETURNING id
		`;
    return result.length;
  };

  return {
    append: async (event) => {
      await ensureSchema();
      const metadataSerialized =
        event.metadata !== undefined ? JSON.stringify(event.metadata) : null;
      await sql`
				INSERT INTO ${sql.unsafe(table)} (at, kind, actor, target, metadata)
				VALUES (
					${event.at},
					${event.kind},
					${event.actor ?? null},
					${event.target ?? null},
					${metadataSerialized}::jsonb
				)
			`;
    },
    list: (filter) =>
      recordAuditCall("reads", `postgres:${table}.list`, () =>
        buildList(filter),
      ),
    name: "postgres",
    prune: (before) =>
      recordAuditCall("reads", `postgres:${table}.prune`, () => prune(before)),
  };
};
