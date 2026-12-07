process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-733: a legacy refresh token (no `sid`, issued before sessions existed) has no session row to
 * compare-and-set, so the token-blacklist insert is the single-winner gate. Two refreshes of the
 * same legacy token can never both mint a session and token pair.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function legacyToken(t: { user: { id: string }; email: string }): Promise<string> {
  const { generateRefreshToken } = await import("../../server/middleware/auth");
  // No sessionId argument: the token carries no `sid`, like one issued before sessions.
  return generateRefreshToken({ id: t.user.id, email: t.email, tokenVersion: 0 } as never);
}

describe("T-733 legacy (no-sid) refresh token", () => {
  it("a sequential refresh succeeds once, then the replay is TOKEN_REVOKED", async () => {
    const t = await h.createTenant({ name: "T733a" });
    const legacy = await legacyToken(t);

    const first = await h.anon.post("/api/auth/refresh", { refreshToken: legacy });
    expect(first.status, first.text).toBe(200);
    expect(first.body.refreshToken).not.toBe(legacy);

    const replay = await h.anon.post("/api/auth/refresh", { refreshToken: legacy });
    expect(replay.status, replay.text).toBe(401);
    expect(replay.body.code).toBe("TOKEN_REVOKED");
  });

  it("two concurrent refreshes: at most one 200, the other 401 TOKEN_REVOKED", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T733b" });
    const legacy = await legacyToken(t);
    const before = await h.sql<{ id: string }>(
      `SELECT id FROM refresh_sessions WHERE user_id = $1`,
      [t.user.id]
    );

    const results = await Promise.all(
      [0, 1].map(() => h.anon.post("/api/auth/refresh", { refreshToken: legacy }))
    );
    const summary = results.map((r) => `${r.status} ${r.text}`).join(" | ");
    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status === 401);
    expect(winners, summary).toHaveLength(1);
    expect(losers, summary).toHaveLength(1);
    expect(losers[0].body.code, summary).toBe("TOKEN_REVOKED");

    // Exactly one new session was created by the race (compare to the sessions that existed before).
    const after = await h.sql<{ id: string }>(
      `SELECT id FROM refresh_sessions WHERE user_id = $1`,
      [t.user.id]
    );
    const known = new Set(before.map((s) => s.id));
    expect(after.filter((s) => !known.has(s.id))).toHaveLength(1);
  });
});
