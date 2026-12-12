import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureSecret } from "../helpers/test-secrets";

// Source inspection is used on purpose: the scripts only run against disposable databases and
// Docker, so the test reads the environment each one hands the production server and runs the
// real validateEnv() on it.
const read = (file: string) => readFileSync(resolve(__dirname, "../..", file), "utf8");
const rehearse = read("docs/release/rehearsal/rehearse.sh");
const bootCheck = read("docs/release/rehearsal/boot-check.mjs");
const drill = read("scripts/ops/railway-restore-drill.sh");
const compose = read("docker-compose.prod.yml");

const SECRETS = {
  DATABASE_URL: "postgres://u:p@127.0.0.1:5432/scratch",
  SESSION_SECRET: fixtureSecret("session"),
  JWT_SECRET: fixtureSecret("jwt"),
  NODE_ENV: "production",
  CAPTCHA_DISABLED_ACK: "true",
};

describe("production boot environment of the release scripts", () => {
  const original = process.env;
  beforeEach(() => {
    vi.resetModules();
    process.env = { PATH: original.PATH } as NodeJS.ProcessEnv;
  });
  afterEach(() => {
    process.env = original;
  });

  const boot = async (env: Record<string, string>) => {
    Object.assign(process.env, env);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    try {
      const { validateEnv } = await import("../../server/config/env");
      validateEnv();
      return { exited: false, output: "" };
    } catch {
      return { exited: true, output: stderr.mock.calls.map(([m]) => String(m)).join("") };
    } finally {
      stderr.mockRestore();
      exit.mockRestore();
    }
  };

  it("rehearse.sh gives the booted app a FRONTEND_URL", async () => {
    const frontend = /FRONTEND_URL="([^"]+)"/.exec(rehearse)?.[1];
    expect(frontend, "rehearse.sh app() must pass FRONTEND_URL").toBeDefined();
    const r = await boot({
      ...SECRETS,
      REDIS_URL: "redis://127.0.0.1:6380",
      FRONTEND_URL: frontend!,
    });
    expect(r.exited).toBe(false);
  });

  it("boot-check.mjs sets FRONTEND_URL to its own address", async () => {
    expect(bootCheck).toMatch(/FRONTEND_URL:\s*base\b/);
    expect(bootCheck).toMatch(/const base = `http:\/\/127\.0\.0\.1:\$\{port\}`/);
    expect(bootCheck).toContain('ALLOW_LOCAL_STORAGE: "true"');
    const r = await boot({
      ...SECRETS,
      REDIS_URL: "redis://127.0.0.1:6380",
      FRONTEND_URL: "http://127.0.0.1:5123",
    });
    expect(r.exited).toBe(false);
  });

  it("railway-restore-drill.sh passes FRONTEND_URL, storage opt-in and Redis to the booted app", async () => {
    expect(drill).toMatch(/FRONTEND_URL="http:\/\/127\.0\.0\.1:\$PORT_USED"/);
    expect(drill).toContain("ALLOW_LOCAL_STORAGE=true");
    expect(drill).toContain('APP_ENV+=("REDIS_URL=$DRILL_REDIS_URL")');
    const r = await boot({
      ...SECRETS,
      REDIS_URL: "redis://127.0.0.1:6380",
      FRONTEND_URL: "http://127.0.0.1:5099",
    });
    expect(r.exited).toBe(false);
  });

  it("an environment without FRONTEND_URL is still refused (the server check is unchanged)", async () => {
    const r = await boot({ ...SECRETS, REDIS_URL: "redis://127.0.0.1:6380" });
    expect(r.exited).toBe(true);
    expect(r.output).toContain("FRONTEND_URL");
  });

  it("docker-compose.prod.yml derives FRONTEND_URL from APP_DOMAIN and lets .env.prod override it", () => {
    expect(compose).toContain(
      "FRONTEND_URL: ${FRONTEND_URL:-https://${APP_DOMAIN:?set APP_DOMAIN in .env.prod}}"
    );
  });
});
