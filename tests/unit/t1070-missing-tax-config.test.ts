import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ capture: vi.fn(), error: vi.fn() }));
vi.mock("../../server/services/monitoring", () => ({ captureException: m.capture }));
vi.mock("../../server/config/logger", () => ({
  createLogger: () => ({ error: m.error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/services/connectors/pq", () => ({ pq: vi.fn() }));

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("missing Stripe tax setting (T-1070)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("STRIPE_TAX_RATE_VAT", "");
    vi.stubEnv("STRIPE_AUTOMATIC_TAX", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("logs the error and alerts once per start, by names only", async () => {
    const { checkStripeTaxConfigAtStartup } = await import("../../server/services/stripe.service");
    checkStripeTaxConfigAtStartup();
    checkStripeTaxConfigAtStartup();
    await tick();
    expect(m.error).toHaveBeenCalledTimes(2);
    expect(m.capture).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(m.capture.mock.calls)).not.toMatch(/=/);
    // The alert email states the problem instead of arriving blank.
    const { summariseForAlert } = await import("../../server/services/ops-alerts");
    const [error, context] = m.capture.mock.calls[0];
    const summary = summariseForAlert(error, context);
    expect(summary.message).toBe(error.message);
    expect(summary.message).not.toBe("");
    expect(summary.where).toBe("job:stripe-tax-config");
  });

  it("does not alert per checkout, only logs", async () => {
    const { logMissingStripeTaxConfig } = await import("../../server/services/stripe.service");
    logMissingStripeTaxConfig();
    await tick();
    expect(m.error).toHaveBeenCalledTimes(1);
    expect(m.capture).not.toHaveBeenCalled();
  });

  it("stays quiet when a tax rate or automatic tax is set, or outside production", async () => {
    const mod = await import("../../server/services/stripe.service");
    vi.stubEnv("STRIPE_AUTOMATIC_TAX", "true");
    mod.checkStripeTaxConfigAtStartup();
    vi.stubEnv("STRIPE_AUTOMATIC_TAX", "");
    vi.stubEnv("STRIPE_TAX_RATE_VAT", "txr_x");
    mod.checkStripeTaxConfigAtStartup();
    vi.stubEnv("STRIPE_TAX_RATE_VAT", "");
    vi.stubEnv("NODE_ENV", "development");
    mod.checkStripeTaxConfigAtStartup();
    await tick();
    expect(m.error).not.toHaveBeenCalled();
    expect(m.capture).not.toHaveBeenCalled();
  });

  it("never throws or waits when the alert itself throws", async () => {
    m.capture.mockImplementation(() => {
      throw new Error("mail not set up");
    });
    const { checkStripeTaxConfigAtStartup } = await import("../../server/services/stripe.service");
    expect(() => checkStripeTaxConfigAtStartup()).not.toThrow();
    await tick();
    expect(m.capture).toHaveBeenCalledTimes(1);
  });
});
