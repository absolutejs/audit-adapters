# @absolutejs/audit-postgres

Postgres-backed `AuditSink` for [@absolutejs/audit](https://github.com/absolutejs/audit)
with first-class Drizzle and tagged-template adapters.

Durable, queryable, and uses the same `metadata.__integrity` field for
tamper-evidence as the in-memory sink — jsonb preserves the chain through
the round-trip.

## Install

```sh
bun add @absolutejs/audit @absolutejs/audit-postgres
bun add postgres        # OR
bun add @neondatabase/serverless
```

`postgres` and `@neondatabase/serverless` are **optional peer deps** — bring
whichever one you already have. Both implement the tagged-template SQL shape
the adapter accepts.

## Usage

### Drizzle

Re-export the package-owned table from your application schema so your normal
Drizzle migration workflow owns its lifecycle:

```ts
export { auditEvents } from "@absolutejs/audit-postgres";
```

Then pass any Drizzle Postgres database:

```ts
import { createAudit, withIntegrity } from "@absolutejs/audit";
import { createDrizzleAuditSink } from "@absolutejs/audit-postgres";

const audit = createAudit({
  sinks: [
    withIntegrity(createDrizzleAuditSink({ db }), {
      secret: process.env.AUDIT_SECRET,
      writerId: "shard-A",
    }),
  ],
});
```

`auditEvents`, `auditDrizzleSchema`, and `createDrizzleAuditSink` pass
metadata objects to the driver unchanged, so they are stored as native JSONB
objects (covered by tests on postgres.js, Bun SQL, and PGlite). The Bun SQL exports (`auditEventsBunSql`,
`auditBunSqlDrizzleSchema`, `createBunSqlDrizzleAuditSink`) remain for
compatibility and map metadata the same way.

Requires drizzle-orm `>=1.0.0-rc.6`. Rows that earlier releases stored as
JSONB strings are still read back as objects.

The Drizzle adapter deliberately never runs DDL at application runtime. It
exports `auditEvents` and `auditDrizzleSchema`, uses native typed JSONB, and
implements the same recent-window, actor, kind, time-range, and prune behavior
as the tagged-template adapter.

If your application intentionally keeps package-owned tables out of its
Drizzle schema, apply this adapter's migration through your existing
PostgreSQL client instead:

```ts
import { runAuditPostgresMigrations } from "@absolutejs/audit-postgres";

await runAuditPostgresMigrations({
  client: {
    query: (text) => sql.unsafe(text),
  },
});
```

The runner applies the package's migrations (`AUDIT_POSTGRES_MIGRATIONS`, today
just `0001_init`) for each validated table name, in order, each in its own
transaction, and records them in `audit_postgres_migrations` with the SHA-256
digest of their SQL. Concurrent runners serialize with a transaction-scoped
advisory lock. It fails closed when:

- an applied migration's SQL changed (its digest no longer matches);
- the journal holds a migration this version doesn't know (a newer version
  migrated the table, and an older one must not run against it);
- a migration's predecessor isn't recorded.

Migrations are numbered from `0001` with no gaps; a new one is appended with
the next number, and a shipped one is never edited. Because each runs exactly
once after every earlier one, a later migration may be destructive. Existing
tables created through the lazy adapter are adopted by the first runner, and
the lazy adapter (`ensureSchema`) itself goes through the same runner. The
runner never creates or closes the injected client.
`getAuditPostgresSchemaSql({ table? })` exposes the baseline SQL for migration
systems that apply SQL themselves, and `auditPostgresMigrationPlan({ table? })`
exposes each migration's ID, SQL, and digest.

### postgres.js

```ts
import postgres from "postgres";
import { createAudit, withIntegrity } from "@absolutejs/audit";
import { createPostgresAuditSink } from "@absolutejs/audit-postgres";

const sql = postgres(process.env.DATABASE_URL!);

const audit = createAudit({
  sinks: [
    withIntegrity(createPostgresAuditSink({ sql }), {
      secret: process.env.AUDIT_SECRET,
      writerId: "shard-A",
    }),
  ],
});

await audit.append({
  kind: "billing.invoice.created",
  actor: "system",
  target: invoice.id,
  metadata: { amountCents: invoice.amountCents },
});
```

### Neon serverless (Lambda / Workers)

```ts
import { neon } from "@neondatabase/serverless";
import { createPostgresAuditSink } from "@absolutejs/audit-postgres";

const sql = neon(process.env.NEON_URL!);
const sink = createPostgresAuditSink({ sql });
```

Same adapter; the only difference is the SQL tag template.

## Schema

The adapter creates this lazily on first `append` / `list` / `prune`:

```sql
CREATE TABLE IF NOT EXISTS audit_events (
  id        bigserial PRIMARY KEY,
  at        bigint    NOT NULL,
  kind      text      NOT NULL,
  actor     text,
  target    text,
  metadata  jsonb
);
CREATE INDEX IF NOT EXISTS audit_events_at_idx       ON audit_events (at DESC);
CREATE INDEX IF NOT EXISTS audit_events_kind_idx     ON audit_events (kind);
CREATE INDEX IF NOT EXISTS audit_events_actor_idx    ON audit_events (actor) WHERE actor IS NOT NULL;
```

- `metadata` is `jsonb` — the `__integrity` chain field rides here untouched
  by the round-trip.
- All three indexes are partial-or-full to cover the common filter paths
  (recent-first lists; per-kind filters; per-actor lookups).
- The table name is customizable via the `table` option (strictly validated
  against `/^[a-zA-Z_][a-zA-Z0-9_]*$/` and limited to 53 characters to defend
  against injection and PostgreSQL index-name truncation — the identifier has
  to be interpolated into the DDL, not parameterized).
- Pass `ensureSchema: false` if you manage migrations yourself.

## API

```ts
const auditEvents: PgTable;
const auditEventsBunSql: PgTable;
const auditDrizzleSchema: { auditEvents: typeof auditEvents };
const auditBunSqlDrizzleSchema: {
  auditEvents: typeof auditEventsBunSql;
};
const createDrizzleAuditSink: ({ db }) => AuditSink;
const createBunSqlDrizzleAuditSink: ({ db }) => AuditSink;
const getAuditPostgresSchemaSql: ({ table? }) => string;
const auditPostgresMigrationPlan: ({ table? }) => Array<{
  id: string;
  sql: string;
  digest: string;
}>;
const runAuditPostgresMigrations: ({ client, table? }) => Promise<void>;
const AUDIT_POSTGRES_MIGRATIONS: ReadonlyArray<{
  id: string; // 0001_init, 0002_…
  sql: (table: string) => string;
}>;

type CreatePostgresAuditSinkOptions = {
  sql: PostgresTag; // postgres-js or @neondatabase/serverless
  table?: string; // default 'audit_events'
  ensureSchema?: boolean; // default true
};

const createPostgresAuditSink: (options) => AuditSink;
```

Returns a standard `AuditSink` implementing `append`, `list` (with `kind` /
`actor` / `since` / `until` / `limit` filters), and `prune(before)`.

## Behavior notes

- **Lazy schema.** First call to any method runs the DDL once; subsequent
  calls skip.
- **Portable row counts.** `prune` uses `RETURNING id` and counts the returned
  array, so it works the same on postgres-js (which exposes `.count`) and
  Neon serverless (which doesn't expose row count the same way).
- **`bigint` `at` column.** Wall-clock `Date.now()` won't exceed
  `Number.MAX_SAFE_INTEGER` for centuries; the row is normalized back to a
  JS `number` on read regardless of driver configuration.
- **`metadata` jsonb-as-string fallback.** Some driver setups return jsonb as
  a string; the sink parses on read so callers never see a `string`.

## Health

`list` and `prune` are recorded in the `audit_reads` check of
`@absolutejs/audit/health`, keyed by sink and table (`postgres:audit_events.list`,
`drizzle-postgres.prune`). A missing table fails it at once. A stored row whose
metadata isn't JSON fails as `invalid`. Appends are recorded by
`@absolutejs/audit` itself.

## Test setup

The Drizzle adapter's PGlite suite is self-contained:

```sh
bun test tests/drizzleAuditSink.test.ts
```

The tagged-template compatibility suite uses a real Postgres service:

```sh
docker run -d --name pg -p 54330:5432 -e POSTGRES_PASSWORD=postgres postgres:16
docker exec pg psql -U postgres -c 'CREATE DATABASE audit_postgres_tests'
bun test
```

Override the DSN via `AUDIT_PG_TEST_URL` to point at your own Postgres.


## Migration to 0.4

Audit 0.3 reports failed appends to the caller. Handle partial delivery and reconcile uncertain writes before replay. A standalone INSERT through this sink is separate from the business commit. For atomic staging, use [Audit's PostgreSQL outbox](https://github.com/absolutejs/audit#durable-delivery-with-postgresql) with the transaction client and its own table.

Kind filters are literal case-sensitive substrings across both drivers. Percent and underscore are ordinary characters. The SQL tag requires unsafe() for validated table identifiers. List limits must be positive integers up to 10,000 for the tagged client and 1,000 for Drizzle. Failed schema initialization can be retried on the next operation.

## License

Apache 2.0. Substrate-adjacent: this adapter only has value
riding `@absolutejs/audit` (which is BSL Tier A). Per the AbsoluteJS
licensing policy, adapters that only ride a Tier A host stay
permissive — see [the policy](https://github.com/absolutejs/...) for the
full reasoning.
