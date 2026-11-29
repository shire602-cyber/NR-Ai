import { describe, expect, it } from "vitest";
import {
  dubaiMonthRange,
  decideActivation,
  validateGrowthEvent,
} from "../../server/services/growth/activation-ledger";

const ev = (
  id: string,
  eventType: string,
  at: string,
  firmId: string | null = null
): Parameters<typeof decideActivation>[0][number] => ({
  id,
  eventType,
  companyId: "c1",
  firmId,
  occurredAt: new Date(at),
});

describe("C2 activation reducer", () => {
  it("needs both a payment and an action", () => {
    expect(decideActivation([])).toBeNull();
    expect(decideActivation([ev("p", "payment_cleared", "2026-12-01T00:00:00Z")])).toBeNull();
    expect(decideActivation([ev("a", "first_eligible_action", "2026-12-01T00:00:00Z")])).toBeNull();
  });

  it("activates at the later of the two events, in either order", () => {
    const p = ev("p", "payment_cleared", "2026-12-01T00:00:00Z", "f1");
    const a = ev("a", "first_eligible_action", "2026-12-05T00:00:00Z");
    for (const events of [
      [p, a],
      [a, p],
    ]) {
      const d = decideActivation(events)!;
      expect(d.paymentEventId).toBe("p");
      expect(d.actionEventId).toBe("a");
      expect(d.activatedAt.toISOString()).toBe("2026-12-05T00:00:00.000Z");
      expect(d.firmId).toBe("f1");
    }
    const early = ev("a2", "first_eligible_action", "2026-11-20T00:00:00Z");
    expect(decideActivation([p, early])!.activatedAt.toISOString()).toBe(
      "2026-12-01T00:00:00.000Z"
    );
  });

  it("never counts excluded event types", () => {
    const excluded = ["trial_started", "sandbox_activity", "staff_demo", "imported_history"];
    const events = excluded.map((t, i) => ev(`x${i}`, t, "2026-12-01T00:00:00Z"));
    expect(decideActivation(events)).toBeNull();
    expect(
      decideActivation([...events, ev("p", "payment_cleared", "2026-12-01T00:00:00Z")])
    ).toBeNull();
  });

  it("uses the earliest evidence event deterministically", () => {
    const d = decideActivation([
      ev("p2", "payment_cleared", "2026-12-03T00:00:00Z"),
      ev("p1", "payment_cleared", "2026-12-02T00:00:00Z"),
      ev("a1", "first_eligible_action", "2026-12-04T00:00:00Z"),
    ])!;
    expect(d.paymentEventId).toBe("p1");
  });

  it("validates event types and sources", () => {
    const base = { idempotencyKey: "k", companyId: "c1", occurredAt: new Date() };
    expect(() =>
      validateGrowthEvent({ ...base, eventType: "payment_cleared", source: "paypal" })
    ).toThrow();
    expect(() =>
      validateGrowthEvent({ ...base, eventType: "payment_cleared", source: "stripe" })
    ).not.toThrow();
    expect(() =>
      validateGrowthEvent({ ...base, eventType: "first_eligible_action", source: "stripe" })
    ).toThrow();
    expect(() =>
      validateGrowthEvent({ ...base, eventType: "bogus" as never, source: "x" })
    ).toThrow();
  });

  it("computes Dubai month boundaries (UTC+4)", () => {
    const r = dubaiMonthRange("2026-12");
    expect(r.start.toISOString()).toBe("2026-11-30T20:00:00.000Z");
    expect(r.end.toISOString()).toBe("2026-12-31T20:00:00.000Z");
    expect(() => dubaiMonthRange("2026-13")).toThrow();
  });
});
