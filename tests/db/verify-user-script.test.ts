/** T-519: scripts/ops/verify-user marks one user verified, idempotently, only when confirmed. */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-519 verify-user", () => {
  it("sets the flag once and is idempotent; refuses a wrong confirm or unknown user", async () => {
    const { setUserVerified } = await import("../../scripts/ops/verify-user-lib");
    const id = randomUUID();
    const email = `t519-${id}@example.test`;
    await h.sql(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'U', 'x')`, [
      id,
      email,
    ]);

    const bad = await setUserVerified({ email, set: true, confirm: "nobody@example.test" });
    expect(bad).toEqual({ ok: false, code: "CONFIRMATION_MISMATCH" });
    const missing = await setUserVerified({
      email: "x@none.test",
      set: true,
      confirm: "x@none.test",
    });
    expect(missing).toEqual({ ok: false, code: "USER_NOT_FOUND" });
    const [untouched] = await h.sql(`SELECT email_verified FROM users WHERE id = $1`, [id]);
    expect(untouched.email_verified).toBe(false);

    const first = await setUserVerified({ email, set: true, confirm: email.toUpperCase() });
    expect(first.ok && first.changed).toBe(true);
    const [row1] = await h.sql(
      `SELECT email_verified, email_verified_at FROM users WHERE id = $1`,
      [id]
    );
    expect(row1.email_verified).toBe(true);
    expect(row1.email_verified_at).not.toBeNull();

    const second = await setUserVerified({ email, set: true, confirm: email });
    expect(second.ok && second.changed).toBe(false);
    const [row2] = await h.sql(`SELECT email_verified_at FROM users WHERE id = $1`, [id]);
    expect(new Date(row2.email_verified_at).getTime()).toBe(
      new Date(row1.email_verified_at).getTime()
    );
  });
});
