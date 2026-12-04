import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ viewer: null as null | { isAdmin: boolean } }));

vi.mock("../../server/db", () => ({
  pool: { query: vi.fn(async () => ({ rows: [{ n: 3 }] })) },
  pingDb: vi.fn(async () => ({ ok: true, latencyMs: 1 })),
  getPoolStats: () => ({}),
}));
vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: vi.fn(),
  adminMiddleware: vi.fn(),
  optionalAuthUser: vi.fn(async () => state.viewer),
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/routes/auth.routes", () => ({ ssoStatus: () => ({}) }));

import { createHealthHandler } from "../../server/routes/admin-health.routes";

async function call(): Promise<any> {
  let body: any;
  const res: any = {
    status: () => res,
    json: (b: unknown) => {
      body = b;
    },
  };
  await createHealthHandler("test")({} as any, res);
  return body;
}

const KEYS = ["RESEND_API_KEY", "SMTP_HOST", "SMTP_USER", "SMTP_PASS"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("health email provider status (T-072)", () => {
  it("reports none and the blocked count to admins when no provider is configured", async () => {
    state.viewer = { isAdmin: true };
    const body = await call();
    expect(body.checks.emailProvider).toBe("none");
    expect(body.checks.emailBlockedNoProvider).toBe(3);
  });

  it("reports whether TOKEN_ENCRYPTION_KEY is set, never the value", async () => {
    state.viewer = { isAdmin: true };
    const saved = process.env.TOKEN_ENCRYPTION_KEY;
    try {
      delete process.env.TOKEN_ENCRYPTION_KEY;
      expect((await call()).checks.tokenEncryptionKeyConfigured).toBe(false);
      process.env.TOKEN_ENCRYPTION_KEY = "short";
      expect((await call()).checks.tokenEncryptionKeyConfigured).toBe(false);
      process.env.TOKEN_ENCRYPTION_KEY = "z".repeat(40);
      const body = await call();
      expect(body.checks.tokenEncryptionKeyConfigured).toBe(true);
      expect(body.checks.tokenEncryptionKey).toBe("dedicated");
      expect(body.checks.tokenEncryptionKeyWarning).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("z".repeat(40));
      delete process.env.TOKEN_ENCRYPTION_KEY;
      const fallback = await call();
      expect(fallback.checks.tokenEncryptionKey).toBe("derived-fallback");
      expect(fallback.checks.tokenEncryptionKeyWarning).toMatch(/TOKEN_ENCRYPTION_KEY/);
    } finally {
      if (saved === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = saved;
    }
  });

  it("reports resend when RESEND_API_KEY is set", async () => {
    state.viewer = { isAdmin: true };
    process.env.RESEND_API_KEY = "re_test";
    expect((await call()).checks.emailProvider).toBe("resend");
  });

  it("reports smtp when SMTP is configured", async () => {
    state.viewer = { isAdmin: true };
    process.env.SMTP_HOST = "h";
    process.env.SMTP_USER = "u";
    process.env.SMTP_PASS = "p";
    expect((await call()).checks.emailProvider).toBe("smtp");
  });

  it("anonymous response carries only status", async () => {
    state.viewer = null;
    process.env.RESEND_API_KEY = "re_test";
    expect(await call()).toEqual({ status: "ok" });
  });
});
