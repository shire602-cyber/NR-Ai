process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-602: an API key or invitation whose request passed auth just before an OAuth pre-hijack reset
 * (users.token_version bump) must not land after it. The insert runs only while the creator's
 * token_version equals the request token's.
 *
 * The interleaving is forced: a second connection holds the users row FOR UPDATE with the bump
 * uncommitted (what the reset transaction does) while the request, which already passed auth on
 * the old version, reaches its insert and waits on the row lock. Needs real Postgres.
 */
import { describe, expect, it } from "vitest";
import pg from "pg";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

/**
 * `patterns` must all appear in the blocked statement's text, so a lock wait from some other
 * query cannot satisfy it (T-787). The api_keys insert is one statement naming its table; the
 * invitation guards wait in a separate `select ... from users ... for share`.
 */
async function untilBlocked(...patterns: string[]): Promise<void> {
  for (let i = 0; i < 100; i++) {
    // A row-lock wait is an ungranted transactionid lock, whose pg_locks.database is NULL, so
    // filtering pg_locks by database never sees it. pg_stat_activity reports it as a Lock wait.
    const waiting = await h.sql(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() ${patterns.map((_, i) => `AND query ILIKE $${i + 1}`).join(" ")} LIMIT 1`,
      patterns.map((p) => `%${p}%`)
    );
    if (waiting.length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the request never blocked on the users row lock");
}

/** Hold users.id FOR UPDATE with token_version bumped, run `during`, then commit. */
async function withResetInFlight<T>(
  t: Tenant,
  probe: string[],
  during: () => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: h.databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [t.user.id]);
    await client.query(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [
      t.user.id,
    ]);
    const pending = during();
    await untilBlocked(...probe);
    await client.query("COMMIT");
    return await pending;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

describe("T-602 inserts are guarded by the creator's token_version", () => {
  it("an API key created while a reset commits first is refused and leaves no row", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T602key" });
    const res = await withResetInFlight(t, ["api_keys"], () =>
      t.as.post(`/api/companies/${t.company.id}/api-keys`, {
        name: "Late key",
        scopes: ["read:accounts"],
      })
    );
    expect(res.status, res.text).toBe(401);
    expect(res.body.code).toBe("TOKEN_REVOKED");
    const rows = await h.sql(`SELECT id FROM api_keys WHERE created_by = $1`, [t.user.id]);
    expect(rows).toHaveLength(0);
  });

  it("an invitation sent while a reset commits first is refused and leaves no row", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T602inv" });
    const res = await withResetInFlight(t, ["users", "for share"], () =>
      t.as.post(`/api/companies/${t.company.id}/team/invite`, {
        email: "late-invite@harness.test",
        role: "viewer",
      })
    );
    expect(res.status, res.text).toBe(401);
    expect(res.body.code).toBe("TOKEN_REVOKED");
    const rows = await h.sql(`SELECT id FROM company_invitations WHERE invited_by = $1`, [
      t.user.id,
    ]);
    expect(rows).toHaveLength(0);
  });

  it("with an unchanged token_version the API key and the invitation are created", async () => {
    const t = await h.createTenant({ name: "T602ok" });
    const key = await t.as.post(`/api/companies/${t.company.id}/api-keys`, {
      name: "Fine",
      scopes: ["read:accounts"],
    });
    expect(key.status, key.text).toBe(201);
    const inv = await t.as.post(`/api/companies/${t.company.id}/team/invite`, {
      email: "fine-invite@harness.test",
      role: "viewer",
    });
    expect(inv.status, inv.text).toBe(201);
  });

  it("the storage insert refuses a stale token version directly", async () => {
    const t = await h.createTenant({ name: "T602storage" });
    const { storage } = await import("../../server/storage");
    await expect(
      storage.createCompanyInvitation(
        {
          companyId: t.company.id,
          email: "direct@harness.test",
          role: "viewer",
          tokenHash: `hash-t602-${t.user.id}`,
          invitedBy: t.user.id,
          status: "pending",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        { requireTokenVersion: 99 }
      )
    ).rejects.toMatchObject({ code: "TOKEN_REVOKED" });
  });
});
