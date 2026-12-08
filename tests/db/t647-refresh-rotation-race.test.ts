process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-647: refresh-token rotation is a compare-and-set. Two parallel refreshes of the same token
 * can never both rotate: at most one gets a new pair, the other takes the reuse path (401
 * TOKEN_REVOKED, session revoked with reuse_detected_at). Needs real Postgres (skipped under PGlite).
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-647 concurrent refresh of one token", () => {
  it("at most one request rotates; the twin takes the reuse path", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T647" });
    const login = await h.anon.post("/api/auth/login", { email: t.email, password: t.password });
    expect(login.status, login.text).toBe(200);
    const presented = login.body.refreshToken as string;

    const results = await Promise.all(
      [0, 1].map(() => h.anon.post("/api/auth/refresh", { refreshToken: presented }))
    );
    const summary = results.map((r) => `${r.status} ${r.text}`).join(" | ");
    const winners = results.filter((r) => r.status === 200);
    const refused = results.filter((r) => r.status === 401);
    // Not exactly one winner: if the twin revokes the session before the CAS, both get 401.
    expect(winners.length, summary).toBeLessThanOrEqual(1);
    expect(refused.length, summary).toBeGreaterThanOrEqual(1);
    for (const r of refused) {
      expect(["TOKEN_REVOKED", "SESSION_REVOKED"], summary).toContain(r.body.code);
    }
    if (winners.length === 1) expect(winners[0].body.refreshToken).not.toBe(presented);

    const sessions = await h.sql<{ revoked_at: Date | null; reuse_detected_at: Date | null }>(
      `SELECT revoked_at, reuse_detected_at FROM refresh_sessions WHERE user_id = $1`,
      [t.user.id]
    );
    // The tenant fixture may create its own session too, so look at the reuse-flagged ones: the
    // raced session is the only one that may be flagged, and it must be revoked.
    const flagged = sessions.filter((s) => s.reuse_detected_at !== null);
    expect(flagged).toHaveLength(1);
    expect(flagged[0].revoked_at).not.toBeNull();
  });

  it("a sequential refresh still rotates and the old token is then refused", async () => {
    const t = await h.createTenant({ name: "T647b" });
    const login = await h.anon.post("/api/auth/login", { email: t.email, password: t.password });
    const first = await h.anon.post("/api/auth/refresh", { refreshToken: login.body.refreshToken });
    expect(first.status, first.text).toBe(200);
    const replay = await h.anon.post("/api/auth/refresh", {
      refreshToken: login.body.refreshToken,
    });
    expect(replay.status).toBe(401);
  });
});
