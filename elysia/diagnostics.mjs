// Package-owned offline checks. Only static call metadata is inspected.
const targets = [{ from: "@absolutejs/audit-elysia", name: "auditElysia" }];
function inspect(input, { absent, unknown }) {
  function auditElysia({
    call,
    pending,
    methods,
    callback,
    get,
    optionalText,
    errors,
    prod,
    warnings,
  }) {
    methods("audit", "append");
    const correlate = get("correlateOtelTraceId");
    if (correlate === unknown) pending.add("correlateOtelTraceId");
    else if (correlate !== absent && typeof correlate !== "boolean")
      errors.add("Set correlateOtelTraceId to a boolean");
    if (correlate === true)
      pending.add("active OpenTelemetry span at audit append");
    if (prod && call.returnLiteral?.("exclude") === true)
      warnings.add(
        "Narrow the exclusion predicate so audited routes are recorded",
      );
    callback("exclude", true);
    optionalText("kind");
    const header = get("requestIdHeader");
    if (header !== null && header !== absent) {
      optionalText("requestIdHeader");
      if (
        typeof header === "string" &&
        /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)$/i.test(
          header,
        )
      )
        errors.add(
          "Use a dedicated request ID header instead of recording credentials",
        );
      if (
        typeof header === "string" &&
        !/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/.test(header)
      )
        errors.add("Use an HTTP header name or null for requestIdHeader");
    }
    if (prod && get("actor") === absent)
      warnings.add(
        "Supply actor to associate requests with the authenticated user",
      );
  }
  auditElysia(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "audit-elysia diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
