import { afterEach, describe, expect, it, vi } from "vitest";
import { __setCaptchaFetchForTests, verifyCaptcha } from "../../server/services/security/captcha";

describe("CAPTCHA verification policy (R4-04)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    __setCaptchaFetchForTests(null);
    vi.restoreAllMocks();
  });

  it("fails closed in production when TURNSTILE_SECRET_KEY is unset", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.CAPTCHA_DISABLED_ACK;
    const v = await verifyCaptcha("any-token", "1.2.3.4");
    expect(v).toEqual({ ok: false, skipped: false, reason: "unavailable" });
  });

  it("skips (pass-through) in the test environment without a secret", async () => {
    process.env.NODE_ENV = "test";
    delete process.env.TURNSTILE_SECRET_KEY;
    expect(await verifyCaptcha(undefined, null)).toEqual({ ok: true, skipped: true });
  });

  it("skips in production only with the explicit CAPTCHA_DISABLED_ACK=true", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.TURNSTILE_SECRET_KEY;
    process.env.CAPTCHA_DISABLED_ACK = "true";
    expect(await verifyCaptcha(undefined, null)).toEqual({ ok: true, skipped: true });
  });

  it("rejects a missing token in production when the secret is set", async () => {
    process.env.NODE_ENV = "production";
    process.env.TURNSTILE_SECRET_KEY = "secret";
    const v = await verifyCaptcha(undefined, null);
    expect(v).toMatchObject({ ok: false, reason: "missing_token" });
  });

  it("fails closed when the verifier is unreachable", async () => {
    process.env.NODE_ENV = "production";
    process.env.TURNSTILE_SECRET_KEY = "secret";
    __setCaptchaFetchForTests(async () => {
      throw new Error("network down");
    });
    expect(await verifyCaptcha("tok", null)).toMatchObject({ ok: false, reason: "unavailable" });
  });
});
