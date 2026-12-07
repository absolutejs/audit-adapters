# Changelog

## [0.2.0] — 2026-12-07

- Migrations are an ordered list (`AUDIT_POSTGRES_MIGRATIONS`), numbered from
  `0001` without gaps and checked on every run, so the schema can evolve,
  destructively if need be: each migration runs once, after the one before it.
- The runner refuses a table whose journal records a migration this version
  doesn't know (migrated by a newer version) and a migration whose predecessor
  isn't recorded.
- The lazy adapter's `ensureSchema` goes through the journaled runner instead
  of running the baseline SQL directly, so both paths share one history. It
  creates `audit_postgres_migrations` on first use.
- `0001_init` is unchanged: databases that recorded its digest keep running.

## [0.1.4] — 2026-07-28

- Adds a package-owned `audit_postgres_migrations` journal with stable
  migration IDs and SHA-256 digests.
- Adopts existing lazy-created tables, serializes concurrent runners with a
  transaction-scoped advisory lock, and fails closed when applied SQL changes.
- Limits custom table names to 53 ASCII identifier characters so derived index
  names cannot collide through PostgreSQL identifier truncation.

## [0.1.3] — 2026-07-28

- Adds explicit Bun SQL table/schema/sink exports that persist metadata objects
  as native JSONB values instead of pre-stringifying them into JSONB strings.
  The existing postgres.js-compatible exports remain unchanged.
- Retains compatibility when reading previously string-encoded rows.
- Adds a raw-storage regression assertion using `jsonb_typeof(metadata)`.

## [0.1.2] — 2026-07-28

- Exports deterministic package-owned PostgreSQL schema SQL and an idempotent
  migration runner that accepts a caller-owned query client.
- Reuses the exported migration SQL for the tagged-template adapter's lazy
  schema initialization so runtime and deployment paths cannot drift.

## [0.0.5] — 2026-07-23

- Encodes Drizzle audit metadata through a portable JSONB codec so Bun SQL,
  postgres.js, Neon and PGlite all persist integrity-chain objects as native
  JSONB instead of relying on driver-specific object parameter behavior.

## [0.0.4] — 2026-07-23

- Adds the package-owned `auditEvents` Drizzle table and
  `createDrizzleAuditSink({ db })`.
- Preserves recent-window ordering, filtering, pruning, native JSONB metadata,
  and integrity-chain behavior without a tagged-template compatibility client.
- Advertises the Drizzle implementation and migration lifecycle through the
  AbsoluteJS manifest while retaining the existing lightweight adapter.

## [0.0.3] — 2026-07-14

- `list({ limit })` now selects the most recent matching rows and returns that
  window oldest-first, matching `@absolutejs/audit@0.0.5` and allowing stable
  integrity writers to resume from the correct chain head after restart.
- Corrects the public `PostgresTag` type to accept the thenable query helpers
  returned by postgres-js, Neon, and Bun SQL rather than requiring a concrete
  `Promise` with an unused `count` property.

## [0.0.1] — 2026-05-30

Initial preview. Postgres-backed `AuditSink` for `@absolutejs/audit`.

### Surface

- **`createPostgresAuditSink({ sql, table?, ensureSchema? })`** — returns
  an `AuditSink` implementing `append` / `list` / `prune`. Accepts any
  postgres-js-compatible tag template (`postgres('postgres://...')`) OR
  `@neondatabase/serverless`'s `neon('postgres://...')` (same shape).
- Lazy schema creation (idempotent `CREATE TABLE IF NOT EXISTS` + indexes
  on first call). Pass `ensureSchema: false` if migrations are external.
- `list` filters: `kind` substring, `actor` exact, `since`/`until`
  window, `limit`. Returns `AuditEvent[]` oldest-first to compose with
  `verifyChain`.
- `prune(before)` uses `RETURNING id` for portable row counts (works
  identically on postgres-js + Neon).
- Strict table-name validation (`/^[a-zA-Z_][a-zA-Z0-9_]*$/`) prevents
  injection through the customizable identifier.

### Tested

12 real-PG integration tests including: round-trip, jsonb metadata,
kind/actor/window/limit filters, prune count, schema idempotency,
`ensureSchema: false`, invalid table name rejection, integrity chain
verified through jsonb round-trip, 20 concurrent appends serialize
correctly.

### License

Apache 2.0 (Tier B substrate-adjacent — rides `@absolutejs/audit`
Tier A).
