// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/audit-postgres", name: "auditPostgresMigrationPlan" },
  {
    from: "@absolutejs/audit-postgres",
    name: "createBunSqlDrizzleAuditSink",
    methods: ["list"],
  },
  {
    from: "@absolutejs/audit-postgres",
    name: "createDrizzleAuditSink",
    methods: ["list"],
  },
  {
    from: "@absolutejs/audit-postgres",
    name: "createPostgresAuditSink",
    methods: ["list"],
  },
  { from: "@absolutejs/audit-postgres", name: "getAuditPostgresSchemaSql" },
];
function inspect(input, { absent, unknown }) {
  function postgres(r, c) {
    const native = c.name === "createPostgresAuditSink";
    if (c.invalidOptions) r.errors.add("Supply a Postgres options object");
    if (c.method) {
      bound(r, "limit", 1, native ? 10000 : 1000);
      return;
    }
    if (c.name.includes("Drizzle")) {
      if (r.object("db"))
        for (const k of ["insert", "select", "delete"]) r.callback("db." + k);
      return;
    }
    check(
      r,
      "table",
      (v) => typeof v === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,52}$/.test(v),
      "Use a simple SQL identifier of at most 53 characters",
      true,
    );
    if (native) {
      r.callback("sql");
      check(
        r,
        "ensureSchema",
        (v) => typeof v === "boolean",
        "Supply a boolean",
        true,
      );
      if (c.callback?.("sql") === true || c.callback?.("sql") === unknown)
        r.pending.add("sql.unsafe");
    }
  }
  function bound(r, key, min, max = Number.MAX_SAFE_INTEGER, optional = true) {
    check(
      r,
      key,
      (v) =>
        typeof v === "number" &&
        Number.isSafeInteger(v) &&
        v >= min &&
        v <= max,
      "Use an integer from " + min + " through " + max,
      optional,
    );
  }
  function check(r, key, valid, problem, optional = false) {
    const v = r.get(key);
    if (optional && v === absent) return;
    if (v === unknown && !r.structured(key)) {
      r.pending.add(key);
      return;
    }
    if (!valid(v)) r.errors.add(problem + " for " + key);
  }
  postgres(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "audit-postgres diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
