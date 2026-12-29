// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/audit-s3", name: "auditObjectKey" },
  {
    from: "@absolutejs/audit-s3",
    name: "createS3AuditSink",
    methods: ["append", "resolve"],
  },
];
function inspect(input, { absent, unknown }) {
  function s3(r, c) {
    if (c.invalidOptions) r.errors.add("Supply an S3 options object");
    if (c.name === "auditObjectKey") {
      const parts = ["tenant", "destination", "eventId"];
      for (const k of parts) identity(r, k);
      try {
        const values = parts.map(r.get);
        if (values.every((v) => typeof v === "string")) {
          const key =
            "audit/outbox/v1/" +
            values.map((v) => "id-" + encodeURIComponent(String(v))).join("/") +
            ".jsonl";
          if (key.length > 1024)
            r.errors.add("Shorten the encoded S3 key to at most 1024 bytes");
        }
      } catch {
        r.errors.add("Use valid Unicode in delivery identifiers");
      }
    } else if (c.method === "resolve") {
      for (const k of ["actor", "reason", "reviewId"]) identity(r, k);
      check(
        r,
        "decision",
        (v) => v === "retry" || v === "confirm",
        "Choose retry or confirm",
      );
    } else if (c.method === "append") {
      identity(r, "kind");
      bound(r, "at", 0, 8640000000000000, false);
    } else {
      r.callback("put");
      for (const k of ["keyFor", "clock", "onPutError", "onReview"])
        r.callback(k, true);
      for (const k of ["maxBatchSize", "maxBatchBytes"]) r.limit(k);
      bound(r, "flushIntervalMs", 0, 2147483647);
      check(r, "prefix", (v) => typeof v === "string", "Supply a string", true);
    }
  }
  function identity(r, key) {
    check(r, key, text, "Supply nonblank text without NUL");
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
  const text = (v) => typeof v === "string" && !!v.trim() && !v.includes("\0");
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
  s3(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "audit-s3 diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
