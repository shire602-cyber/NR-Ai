/**
 * T-451: the readiness migration check compares the Drizzle ledger with
 * migrations/meta/_journal.json. The harness database is built by the real migrator
 * (runMigrations), so "ok" here proves the comparison matches what the migrator writes, and
 * deleting the newest ledger row must flip it to "pending". The harness mounts its own minimal
 * Express app (no /health/ready), so this exercises checkMigrationsApplied directly; the route
 * wiring is covered in tests/unit/t451-ready-migrations.test.ts.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

useHarness();

describe("T-451 migration readiness on a migrated database", () => {
  it("is ok when fully migrated and pending when the newest migration is missing", async () => {
    const { checkMigrationsApplied, resetMigrationReadinessForTests } =
      await import("../../server/migration-readiness");
    resetMigrationReadinessForTests();
    expect(await checkMigrationsApplied()).toBe("ok");

    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(
      sql`DELETE FROM "drizzle"."__drizzle_migrations"
          WHERE "created_at" = (SELECT MAX("created_at") FROM "drizzle"."__drizzle_migrations")`
    );
    resetMigrationReadinessForTests();
    expect(await checkMigrationsApplied()).toBe("pending");
    resetMigrationReadinessForTests();
  });
});
