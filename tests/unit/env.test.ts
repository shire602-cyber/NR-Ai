import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fixtureSecret } from "../helpers/test-secrets";

const SESSION_FIXTURE = fixtureSecret("session");
const JWT_FIXTURE = fixtureSecret("jwt");
const TOKEN_FIXTURE = fixtureSecret("token");

describe("Environment Validation", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("should accept valid environment variables", async () => {
    process.env.DATABASE_URL = "postgresql://user:pass@host:5432/db";
    process.env.SESSION_SECRET = "a".repeat(32);
    process.env.JWT_SECRET = "b".repeat(32);
    process.env.NODE_ENV = "test";
    process.env.PORT = "5000";

    const { validateEnv } = await import("../../server/config/env");
    const env = validateEnv();

    expect(env.DATABASE_URL).toBe("postgresql://user:pass@host:5432/db");
    expect(env.PORT).toBe(5000);
    expect(env.NODE_ENV).toBe("test");
  });

  describe("production boot requirements", () => {
    const base = () => {
      process.env.DATABASE_URL = "postgresql://user:pass@host:5432/db";
      process.env.SESSION_SECRET = SESSION_FIXTURE;
      process.env.JWT_SECRET = JWT_FIXTURE;
      delete process.env.FRONTEND_URL;
      delete process.env.REDIS_URL;
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      delete process.env.VERCEL;
      // CAPTCHA and Stripe have their own cases below; the other cases acknowledge a CAPTCHA-less boot.
      process.env.CAPTCHA_DISABLED_ACK = "true";
      delete process.env.STRIPE_SECRET_KEY;
      delete process.env.STRIPE_WEBHOOK_SECRET;
      delete process.env.INVOICE_PAYMENTS_ENABLED;
    };
    const run = async (scope?: "server" | "migrate") => {
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit called");
      });
      try {
        const { validateEnv } = await import("../../server/config/env");
        let exited = false;
        try {
          validateEnv(scope ? { scope } : undefined);
        } catch {
          exited = true;
        }
        return { exited, output: stderr.mock.calls.map(([m]) => String(m)).join("") };
      } finally {
        stderr.mockRestore();
        exit.mockRestore();
      }
    };

    it("warns once, and still boots, in production without TOKEN_ENCRYPTION_KEY", async () => {
      base();
      process.env.NODE_ENV = "production";
      process.env.FRONTEND_URL = "https://app.example.com";
      process.env.REDIS_URL = "redis://localhost:6379";
      delete process.env.TOKEN_ENCRYPTION_KEY;
      const r = await run();
      expect(r.exited).toBe(false);
      expect(r.output.match(/TOKEN_ENCRYPTION_KEY is unset/g)).toHaveLength(1);
      expect(r.output).not.toContain(SESSION_FIXTURE);

      process.env.TOKEN_ENCRYPTION_KEY = TOKEN_FIXTURE;
      vi.resetModules();
      const configured = await run();
      expect(configured.output).not.toContain("TOKEN_ENCRYPTION_KEY");
    });

    it("warns distinctly, without printing it, when TOKEN_ENCRYPTION_KEY is under 32 chars", async () => {
      base();
      process.env.NODE_ENV = "production";
      process.env.FRONTEND_URL = "https://app.example.com";
      process.env.REDIS_URL = "redis://localhost:6379";
      process.env.TOKEN_ENCRYPTION_KEY = "short-secret-key";
      const r = await run();
      expect(r.exited).toBe(false);
      expect(r.output).toContain("shorter than 32 characters");
      expect(r.output).not.toContain("TOKEN_ENCRYPTION_KEY is unset");
      expect(r.output).not.toContain("short-secret-key");
    });

    describe("secret strength (A1/R8-01)", () => {
      const prod = () => {
        base();
        process.env.NODE_ENV = "production";
        process.env.FRONTEND_URL = "https://app.example.com";
        process.env.REDIS_URL = "redis://localhost:6379";
        delete process.env.TOKEN_ENCRYPTION_KEY;
      };
      const strongT = TOKEN_FIXTURE;

      it("accepts strong distinct secrets", async () => {
        prod();
        process.env.TOKEN_ENCRYPTION_KEY = strongT;
        const r = await run();
        expect(r.exited).toBe(false);
      });

      it.each([
        ["SESSION_SECRET", "your-session-secret-at-least-32-characters-long"],
        ["JWT_SECRET", "your-jwt-secret-at-least-32-characters-long-different-from-session"],
        ["TOKEN_ENCRYPTION_KEY", "your-token-encryption-key-at-least-32-characters-long"],
        [
          "SESSION_SECRET",
          `prefix-${fixtureSecret("p1", 10)}-your-session-secret-suffix-${fixtureSecret("p2", 8)}`,
        ],
        ["SESSION_SECRET", "a".repeat(40)],
        ["JWT_SECRET", "abababababababababababababababab"],
        ["JWT_SECRET", "abcabcabcabcabcabcabcabcabcabcabc"],
        ["SESSION_SECRET", "abcdefghi".repeat(5)],
        ["TOKEN_ENCRYPTION_KEY", "k".repeat(40)],
        ["SESSION_SECRET", `${fixtureSecret("w1", 24)}-changeme-Gs`],
        ["JWT_SECRET", `Password1234${fixtureSecret("w2", 24)}`],
        ["SESSION_SECRET", `${fixtureSecret("w3", 18)}-QWERTY-${fixtureSecret("w4", 6)}`],
        ["JWT_SECRET", `${fixtureSecret("w5", 26)}-Example-Gs`],
        ["TOKEN_ENCRYPTION_KEY", `${fixtureSecret("w6", 20)}-DEFAULT-Hd4Gs`],
        ["SESSION_SECRET", fixtureSecret("r10", 10).repeat(5)],
        ["JWT_SECRET", fixtureSecret("r16", 16).repeat(3)],
      ])("refuses weak %s (%s) without echoing it", async (name, value) => {
        prod();
        process.env[name] = value;
        const r = await run();
        expect(r.exited).toBe(true);
        expect(r.output).toContain(name);
        expect(r.output).toContain("openssl rand -base64 48");
        expect(r.output).not.toContain(value);
      });

      it("refuses JWT_SECRET equal to SESSION_SECRET", async () => {
        prod();
        process.env.JWT_SECRET = process.env.SESSION_SECRET;
        const r = await run();
        expect(r.exited).toBe(true);
        expect(r.output).toContain("JWT_SECRET: must differ from SESSION_SECRET");
        expect(r.output).not.toContain(process.env.SESSION_SECRET as string);
      });

      it("refuses TOKEN_ENCRYPTION_KEY equal to SESSION_SECRET or JWT_SECRET", async () => {
        prod();
        process.env.TOKEN_ENCRYPTION_KEY = process.env.SESSION_SECRET;
        expect((await run()).output).toContain(
          "TOKEN_ENCRYPTION_KEY: must differ from SESSION_SECRET"
        );
        vi.resetModules();
        process.env.TOKEN_ENCRYPTION_KEY = process.env.JWT_SECRET;
        expect((await run()).output).toContain("TOKEN_ENCRYPTION_KEY: must differ from JWT_SECRET");
      });

      it("does not apply strength rules outside production", async () => {
        base();
        process.env.NODE_ENV = "development";
        process.env.SESSION_SECRET = "a".repeat(32);
        process.env.JWT_SECRET = "a".repeat(32);
        const r = await run();
        expect(r.exited).toBe(false);
      });
    });

    it("exits in production without FRONTEND_URL", async () => {
      base();
      process.env.NODE_ENV = "production";
      process.env.REDIS_URL = "redis://localhost:6379";
      const r = await run();
      expect(r.exited).toBe(true);
      expect(r.output).toContain("FRONTEND_URL");
    });

    it("exits in production without Redis", async () => {
      base();
      process.env.NODE_ENV = "production";
      process.env.FRONTEND_URL = "https://app.example.com";
      process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.com";
      const r = await run();
      expect(r.exited).toBe(true);
      expect(r.output).toContain("REDIS_URL");
    });

    it.each([
      { REDIS_URL: "redis://localhost:6379" },
      { UPSTASH_REDIS_REST_URL: "https://r.example.com", UPSTASH_REDIS_REST_TOKEN: "tok" },
    ])("passes in production with FRONTEND_URL and Redis (%o)", async (redis) => {
      base();
      process.env.NODE_ENV = "production";
      process.env.FRONTEND_URL = "https://app.example.com";
      Object.assign(process.env, redis);
      const r = await run();
      expect(r.exited).toBe(false);
      expect(r.output).toContain("AUTH_PUBLIC_URL is unset");
    });

    it("migrate-only scope does not require FRONTEND_URL or Redis in production", async () => {
      base();
      process.env.NODE_ENV = "production";
      const migrate = await run("migrate");
      expect(migrate.exited).toBe(false);
      expect(migrate.output).not.toContain("FRONTEND_URL");
      // The same environment still refuses to boot the web server.
      const server = await run("server");
      expect(server.exited).toBe(true);
      expect(server.output).toContain("FRONTEND_URL");
      expect(server.output).toContain("REDIS_URL");
    });

    it("migrate-only scope still requires the database and secrets", async () => {
      base();
      process.env.NODE_ENV = "production";
      delete process.env.DATABASE_URL;
      const r = await run("migrate");
      expect(r.exited).toBe(true);
      expect(r.output).toContain("DATABASE_URL");
    });

    describe("R4-04 CAPTCHA and Stripe webhook requirements", () => {
      const prod = () => {
        base();
        process.env.NODE_ENV = "production";
        process.env.FRONTEND_URL = "https://app.example.com";
        process.env.REDIS_URL = "redis://localhost:6379";
        delete process.env.CAPTCHA_DISABLED_ACK;
        delete process.env.TURNSTILE_SECRET_KEY;
        delete process.env.TURNSTILE_SITE_KEY;
      };

      it("refuses to boot in production without Turnstile keys or the ACK", async () => {
        prod();
        const r = await run();
        expect(r.exited).toBe(true);
        expect(r.output).toContain("TURNSTILE_SECRET_KEY");
        expect(r.output).toContain("TURNSTILE_SITE_KEY");
      });

      it("refuses to boot with only the secret key", async () => {
        prod();
        process.env.TURNSTILE_SECRET_KEY = "secret";
        const r = await run();
        expect(r.exited).toBe(true);
        expect(r.output).toContain("TURNSTILE_SITE_KEY");
        expect(r.output).not.toContain("TURNSTILE_SECRET_KEY:");
      });

      it("boots with both Turnstile keys", async () => {
        prod();
        process.env.TURNSTILE_SECRET_KEY = "secret";
        process.env.TURNSTILE_SITE_KEY = "site";
        expect((await run()).exited).toBe(false);
      });

      it("boots with CAPTCHA_DISABLED_ACK=true and logs a loud warning", async () => {
        prod();
        process.env.CAPTCHA_DISABLED_ACK = "true";
        const r = await run();
        expect(r.exited).toBe(false);
        expect(r.output).toContain("CAPTCHA_DISABLED_ACK=true");
        expect(r.output).toContain("WITHOUT bot protection");
      });

      it("does not require Turnstile in development", async () => {
        prod();
        process.env.NODE_ENV = "development";
        expect((await run()).exited).toBe(false);
      });

      it("requires STRIPE_WEBHOOK_SECRET when STRIPE_SECRET_KEY is set", async () => {
        prod();
        process.env.CAPTCHA_DISABLED_ACK = "true";
        process.env.STRIPE_SECRET_KEY = "sk_live_x";
        const r = await run();
        expect(r.exited).toBe(true);
        expect(r.output).toContain("STRIPE_WEBHOOK_SECRET");
        vi.resetModules();
        process.env.STRIPE_WEBHOOK_SECRET = "whsec_x";
        expect((await run()).exited).toBe(false);
      });

      it("does not require a webhook secret when Stripe is not configured", async () => {
        prod();
        process.env.CAPTCHA_DISABLED_ACK = "true";
        expect((await run()).exited).toBe(false);
      });
    });

    it("does not require them in development", async () => {
      base();
      process.env.NODE_ENV = "development";
      const r = await run();
      expect(r.exited).toBe(false);
    });
  });

  it("should reject missing DATABASE_URL", async () => {
    delete process.env.DATABASE_URL;
    process.env.SESSION_SECRET = "a".repeat(32);
    process.env.JWT_SECRET = "b".repeat(32);

    const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });

    const { validateEnv } = await import("../../server/config/env");

    expect(() => validateEnv()).toThrow("process.exit called");
    mockExit.mockRestore();
  });

  it("should reject short SESSION_SECRET", async () => {
    process.env.DATABASE_URL = "postgresql://user:pass@host:5432/db";
    process.env.SESSION_SECRET = "tooshort";
    process.env.JWT_SECRET = "b".repeat(32);

    const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });

    const { validateEnv } = await import("../../server/config/env");

    expect(() => validateEnv()).toThrow("process.exit called");
    mockExit.mockRestore();
  });

  it("should default NODE_ENV to development", async () => {
    delete process.env.NODE_ENV;
    process.env.DATABASE_URL = "postgresql://user:pass@host:5432/db";
    process.env.SESSION_SECRET = "a".repeat(32);
    process.env.JWT_SECRET = "b".repeat(32);

    const { validateEnv } = await import("../../server/config/env");
    const env = validateEnv();

    expect(env.NODE_ENV).toBe("development");
  });

  it("should default PORT to 5000", async () => {
    delete process.env.PORT;
    process.env.DATABASE_URL = "postgresql://user:pass@host:5432/db";
    process.env.SESSION_SECRET = "a".repeat(32);
    process.env.JWT_SECRET = "b".repeat(32);

    const { validateEnv } = await import("../../server/config/env");
    const env = validateEnv();

    expect(env.PORT).toBe(5000);
  });

  describe("T-285 AI_MONTHLY_* company cap defaults", () => {
    const base = () => {
      process.env.DATABASE_URL = "postgresql://user:pass@host:5432/db";
      process.env.SESSION_SECRET = "a".repeat(32);
      process.env.JWT_SECRET = "b".repeat(32);
      process.env.NODE_ENV = "test";
    };

    it("defaults to 5000000 tokens and USD 100, and a blank value means the default", async () => {
      base();
      delete process.env.AI_MONTHLY_TOKEN_CAP;
      process.env.AI_MONTHLY_COST_CAP_USD = "";
      const { validateEnv } = await import("../../server/config/env");
      const env = validateEnv();
      expect(env.AI_MONTHLY_TOKEN_CAP).toBe(5_000_000);
      expect(env.AI_MONTHLY_COST_CAP_USD).toBe(100);
    });

    it("treats whitespace-only values as the default, for company and user caps", async () => {
      base();
      process.env.AI_MONTHLY_TOKEN_CAP = "   ";
      process.env.AI_MONTHLY_COST_CAP_USD = "\t";
      process.env.AI_USER_MONTHLY_TOKEN_CAP = " ";
      process.env.AI_USER_MONTHLY_COST_CAP_USD = "  ";
      const { validateEnv } = await import("../../server/config/env");
      const env = validateEnv();
      expect(env.AI_MONTHLY_TOKEN_CAP).toBe(5_000_000);
      expect(env.AI_MONTHLY_COST_CAP_USD).toBe(100);
      expect(env.AI_USER_MONTHLY_TOKEN_CAP).toBe(500_000);
      expect(env.AI_USER_MONTHLY_COST_CAP_USD).toBe(10);
    });

    it("accepts 0 (unlimited) and explicit values", async () => {
      base();
      process.env.AI_MONTHLY_TOKEN_CAP = "0";
      process.env.AI_MONTHLY_COST_CAP_USD = "2.5";
      const { validateEnv } = await import("../../server/config/env");
      const env = validateEnv();
      expect(env.AI_MONTHLY_TOKEN_CAP).toBe(0);
      expect(env.AI_MONTHLY_COST_CAP_USD).toBe(2.5);
    });

    it.each([
      ["AI_MONTHLY_TOKEN_CAP", "-1"],
      ["AI_MONTHLY_TOKEN_CAP", "1.5"],
      ["AI_MONTHLY_TOKEN_CAP", "lots"],
      ["AI_MONTHLY_COST_CAP_USD", "-0.5"],
      ["AI_MONTHLY_COST_CAP_USD", "free"],
    ])("rejects %s=%s", async (name, value) => {
      base();
      process.env[name] = value;
      const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit called");
      });
      const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        const { validateEnv } = await import("../../server/config/env");
        expect(() => validateEnv()).toThrow("process.exit called");
      } finally {
        mockExit.mockRestore();
        write.mockRestore();
      }
    });
  });

  describe("T-265 AI_USER_MONTHLY_* caps", () => {
    const base = () => {
      process.env.DATABASE_URL = "postgresql://user:pass@host:5432/db";
      process.env.SESSION_SECRET = "a".repeat(32);
      process.env.JWT_SECRET = "b".repeat(32);
      process.env.NODE_ENV = "test";
    };

    it("defaults to 500000 tokens and USD 10, and a blank value means the default", async () => {
      base();
      delete process.env.AI_USER_MONTHLY_TOKEN_CAP;
      process.env.AI_USER_MONTHLY_COST_CAP_USD = "";
      const { validateEnv } = await import("../../server/config/env");
      const env = validateEnv();
      expect(env.AI_USER_MONTHLY_TOKEN_CAP).toBe(500_000);
      expect(env.AI_USER_MONTHLY_COST_CAP_USD).toBe(10);
    });

    it("accepts 0 (unlimited) and explicit values", async () => {
      base();
      process.env.AI_USER_MONTHLY_TOKEN_CAP = "0";
      process.env.AI_USER_MONTHLY_COST_CAP_USD = "2.5";
      const { validateEnv } = await import("../../server/config/env");
      const env = validateEnv();
      expect(env.AI_USER_MONTHLY_TOKEN_CAP).toBe(0);
      expect(env.AI_USER_MONTHLY_COST_CAP_USD).toBe(2.5);
    });

    it.each([
      ["AI_USER_MONTHLY_TOKEN_CAP", "-1"],
      ["AI_USER_MONTHLY_TOKEN_CAP", "1.5"],
      ["AI_USER_MONTHLY_TOKEN_CAP", "lots"],
      ["AI_USER_MONTHLY_COST_CAP_USD", "-0.5"],
      ["AI_USER_MONTHLY_COST_CAP_USD", "free"],
    ])("rejects %s=%s", async (name, value) => {
      base();
      process.env[name] = value;
      const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit called");
      });
      const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        const { validateEnv } = await import("../../server/config/env");
        expect(() => validateEnv()).toThrow("process.exit called");
      } finally {
        mockExit.mockRestore();
        write.mockRestore();
      }
    });
  });
});
