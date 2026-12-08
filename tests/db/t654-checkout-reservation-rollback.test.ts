import { beforeEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const stripe = vi.hoisted(() => ({
  createSession: vi.fn(),
  listSessions: vi.fn(),
  listSubscriptions: vi.fn(),
  retrieveSubscription: vi.fn(),
  updateSubscription: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: stripe.createSession, list: stripe.listSessions } };
    subscriptions = {
      list: stripe.listSubscriptions,
      retrieve: stripe.retrieveSubscription,
      update: stripe.updateSubscription,
    };
  },
}));

vi.mock("../../server/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config/env")>();
  return { ...actual, getEnv: () => ({ ...actual.getEnv(), STRIPE_SECRET_KEY: "fixture" }) };
});

beforeEach(() => {
  vi.resetAllMocks();
  stripe.listSessions.mockReturnValue([]);
  stripe.listSubscriptions.mockReturnValue([]);
});

/** Stripe SDK errors carry their class name in `type`; the SDK itself is mocked here. */
function stripeError(type: string, message: string) {
  return Object.assign(new Error(message), { type });
}

async function setup() {
  const t = await h.createTenant();
  const companyId = t.company.id;
  await h.sql(
    `UPDATE subscriptions SET stripe_customer_id = 'fixture-customer',
      trial_ends_at = now() + interval '4 days' WHERE company_id = $1`,
    [companyId]
  );
  const { createCheckoutSession, PLAN_PRICE_MAP } =
    await import("../../server/services/stripe.service");
  const oldPrice = PLAN_PRICE_MAP.starter.monthly;
  PLAN_PRICE_MAP.starter.monthly = "fixture-price";
  const checkout = () =>
    createCheckoutSession(
      companyId,
      "starter",
      "monthly",
      "https://example.test/success",
      "https://example.test/cancel"
    );
  const reservation = async () => {
    const [row] = await h.sql<{ expires: Date | null }>(
      "SELECT stripe_first_checkout_expires_at AS expires FROM companies WHERE id = $1",
      [companyId]
    );
    return row.expires;
  };
  return {
    companyId,
    checkout,
    reservation,
    restore: () => {
      PLAN_PRICE_MAP.starter.monthly = oldPrice;
    },
  };
}

it("[T-654] clears the reservation when session creation fails, so the next checkout proceeds", async () => {
  const { checkout, reservation, restore } = await setup();
  try {
    stripe.createSession.mockRejectedValueOnce(
      stripeError("StripeInvalidRequestError", "stripe is down")
    );
    await expect(checkout()).rejects.toThrow("stripe is down");
    expect(stripe.createSession).toHaveBeenCalledTimes(1);
    expect(await reservation()).toBeNull();

    stripe.createSession.mockResolvedValueOnce({ url: "https://checkout.example.test" });
    await expect(checkout()).resolves.toBe("https://checkout.example.test");
    expect(stripe.createSession).toHaveBeenCalledTimes(2);
    expect(await reservation()).not.toBeNull();
  } finally {
    restore();
  }
});

it.each(["StripeConnectionError", "StripeAPIError"])(
  "[T-654] keeps the reservation after an ambiguous %s, so a retry cannot open a second checkout",
  async (type) => {
    const { checkout, reservation, restore } = await setup();
    try {
      stripe.createSession.mockRejectedValueOnce(stripeError(type, "socket hang up"));
      await expect(checkout()).rejects.toThrow("socket hang up");
      const held = await reservation();
      expect(held).not.toBeNull();

      await expect(checkout()).rejects.toMatchObject({ code: "STRIPE_CHECKOUT_IN_PROGRESS" });
      expect(stripe.createSession).toHaveBeenCalledTimes(1);
      expect((await reservation())?.getTime()).toBe(held!.getTime());
    } finally {
      restore();
    }
  }
);

it("[T-654] restores the previous reservation and never clobbers a newer one", async () => {
  const { companyId, checkout, reservation, restore } = await setup();
  try {
    // An expired earlier reservation is put back as it was after a failed create.
    const old = new Date(Date.now() - 3 * 3_600_000);
    old.setMilliseconds(0);
    await h.sql("UPDATE companies SET stripe_first_checkout_expires_at = $2 WHERE id = $1", [
      companyId,
      old,
    ]);
    stripe.createSession.mockRejectedValueOnce(
      stripeError("StripeInvalidRequestError", "stripe is down")
    );
    await expect(checkout()).rejects.toThrow("stripe is down");
    expect((await reservation())?.getTime()).toBe(old.getTime());

    // A concurrent checkout reserved a newer expiry while this create was failing.
    const newer = new Date(Date.now() + 30 * 60_000);
    newer.setMilliseconds(0);
    stripe.createSession.mockImplementationOnce(async () => {
      await h.sql("UPDATE companies SET stripe_first_checkout_expires_at = $2 WHERE id = $1", [
        companyId,
        newer,
      ]);
      throw stripeError("StripeInvalidRequestError", "stripe timed out");
    });
    await expect(checkout()).rejects.toThrow("stripe timed out");
    expect((await reservation())?.getTime()).toBe(newer.getTime());
  } finally {
    restore();
  }
});
