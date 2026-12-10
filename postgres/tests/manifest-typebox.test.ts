import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings is a typebox 1.x object", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("every tool input is a typebox 1.x object or union", () => {
    for (const [name, tool] of Object.entries(manifest.tools ?? {})) {
      expect({
        name,
        typebox: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ name, typebox: true });
    }
  });

  test("Value.Default applies the Postgres sink setting defaults", () => {
    const implementation = manifest.implements?.find(
      (entry) => entry.factory === "createPostgresAuditSink",
    );
    expect(Type.IsObject(implementation?.settings)).toBe(true);
    expect(
      Value.Default(implementation?.settings ?? Type.Object({}), {}),
    ).toEqual({
      ensureSchema: true,
      table: "audit_events",
    });
  });
});
