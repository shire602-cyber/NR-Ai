process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-741: a replayed legacy (no-sid) refresh token writes the same `auth.token_reuse_detected`
 * audit event as the session path (T-647), so theft of a pre-session token is visible.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function legacyToken(t: { user: { id: string }; email: string }): Promise<string> {
  const { generateRefreshToken } = await import("../../server/middleware/auth");
  return generateRefreshToken({ id: t.user.id, email: t.email, tokenVersion: 0 } as never);
}

async function reuseEvents(userId: string) {
  return h.sql<{ id: string }>(
    `SELECT id FROM audit_logs WHERE user_id = $1 AND action = 'auth.token_reuse_detected'`,
    [userId]
  );
}

describe("T-741 legacy refresh reuse audit", () => {
  it("replaying a consumed legacy token writes auth.token_reuse_detected", async () => {
    const t = await h.createTenant({ name: "T741a" });
    const legacy = await legacyToken(t);
    expect(await reuseEvents(t.user.id)).toHaveLength(0);

    const first = await h.anon.post("/api/auth/refresh", { refreshToken: legacy });
    expect(first.status, first.text).toBe(200);
    expect(await reuseEvents(t.user.id)).toHaveLength(0);

    const replay = await h.anon.post("/api/auth/refresh", { refreshToken: legacy });
    expect(replay.status, replay.text).toBe(401);
    expect(replay.body.code).toBe("TOKEN_REVOKED");
    expect(await reuseEvents(t.user.id)).toHaveLength(1);
  });

  it("T-787: repeated replays of the same consumed legacy token are audited once", async () => {
    const t = await h.createTenant({ name: "T741c" });
    const legacy = await legacyToken(t);
    const first = await h.anon.post("/api/auth/refresh", { refreshToken: legacy });
    expect(first.status, first.text).toBe(200);
    for (let i = 0; i < 3; i++) {
      const replay = await h.anon.post("/api/auth/refresh", { refreshToken: legacy });
      expect(replay.status, replay.text).toBe(401);
    }
    expect(await reuseEvents(t.user.id)).toHaveLength(1);
  });

  it("the race loser of two concurrent legacy refreshes is audited", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T741b" });
    const legacy = await legacyToken(t);
    const results = await Promise.all(
      [0, 1].map(() => h.anon.post("/api/auth/refresh", { refreshToken: legacy }))
    );
    const summary = results.map((r) => `${r.status} ${r.text}`).join(" | ");
    expect(
      results.filter((r) => r.status === 200),
      summary
    ).toHaveLength(1);
    expect(await reuseEvents(t.user.id), summary).toHaveLength(1);
  });
});
