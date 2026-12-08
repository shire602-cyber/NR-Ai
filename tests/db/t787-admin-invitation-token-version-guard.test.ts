process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-787: admin client invitations (the `invitations` table, which the OAuth pre-hijack reset
 * revokes) are guarded by the creator's token_version like T-602's team invitations. The
 * interleaving is forced: a second connection holds the admin's users row FOR UPDATE with the
 * bump uncommitted while the request, already past auth on the old version, reaches its insert.
 * Needs real Postgres.
 */
import { describe, expect, it } from "vitest";
import pg from "pg";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function untilBlocked(table: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const waiting = await h.sql(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query ILIKE $1 LIMIT 1`,
      [`%${table}%`]
    );
    if (waiting.length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the request never blocked on the users row lock");
}

async function withResetInFlight<T>(t: Tenant, during: () => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: h.databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [t.user.id]);
    await client.query(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [
      t.user.id,
    ]);
    const pending = during();
    await untilBlocked("invitations");
    await client.query("COMMIT");
    return await pending;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

describe("T-787 admin invitations are guarded by the creator's token_version", () => {
  it("an admin invitation sent while a reset commits first is refused and leaves no row", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const admin = await h.createTenant({ name: "T787admin", isAdmin: true });
    const res = await withResetInFlight(admin, () =>
      admin.as.post("/api/admin/invitations", {
        email: "t787-late@harness.test",
        role: "client",
        userType: "client",
      })
    );
    expect(res.status, res.text).toBe(401);
    expect(res.body.code).toBe("TOKEN_REVOKED");
    const rows = await h.sql(`SELECT id FROM invitations WHERE invited_by = $1`, [admin.user.id]);
    expect(rows).toHaveLength(0);
  });

  it("with an unchanged token_version the admin invitation is created", async () => {
    const admin = await h.createTenant({ name: "T787ok", isAdmin: true });
    const res = await admin.as.post("/api/admin/invitations", {
      email: "t787-fine@harness.test",
      role: "client",
      userType: "client",
    });
    expect(res.status, res.text).toBe(201);
  });

  it("the storage insert refuses a stale token version directly", async () => {
    const admin = await h.createTenant({ name: "T787storage", isAdmin: true });
    const { storage } = await import("../../server/storage");
    await expect(
      storage.createInvitation(
        {
          email: "t787-direct@harness.test",
          role: "client",
          userType: "client",
          token: `t787-${admin.user.id}`,
          invitedBy: admin.user.id,
          status: "pending",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        { requireTokenVersion: 99 }
      )
    ).rejects.toMatchObject({ code: "TOKEN_REVOKED" });
  });
});
