/**
 * A1 pure parts: the Dubai month the invoice allowance is counted in, the Idempotency-Key reader,
 * and the live-activation onboarding state of e-invoicing (never blank, never an error).
 */
import { describe, expect, it } from "vitest";
import { dubaiMonthBounds, idempotencyKeyOf } from "../../server/services/billing/invoice-quota";
import { activationFor } from "../../server/services/einvoice/readiness";

describe("dubaiMonthBounds", () => {
  it("rolls the month at midnight Dubai (UTC+4), not UTC", () => {
    // 2026-11-30 20:30 UTC is 2026-12-01 00:30 in Dubai: already December.
    const late = dubaiMonthBounds(new Date("2026-11-30T20:30:00Z"));
    expect(late.period).toBe("2026-12");
    expect(late.start.toISOString()).toBe("2026-11-30T20:00:00.000Z");
    expect(late.end.toISOString()).toBe("2026-12-31T20:00:00.000Z");
    // 2026-11-30 19:59 UTC is still 23:59 on 30 November in Dubai.
    expect(dubaiMonthBounds(new Date("2026-11-30T19:59:00Z")).period).toBe("2026-11");
  });

  it("handles the year boundary", () => {
    const b = dubaiMonthBounds(new Date("2026-12-31T21:00:00Z"));
    expect(b.period).toBe("2027-01");
    expect(b.end.toISOString()).toBe("2027-01-31T20:00:00.000Z");
  });
});

describe("idempotencyKeyOf", () => {
  it("accepts a plausible key and ignores anything else", () => {
    expect(idempotencyKeyOf("retry-key-12345")).toBe("retry-key-12345");
    expect(idempotencyKeyOf(["abcdefgh1234"])).toBe("abcdefgh1234");
    for (const bad of [undefined, "", "short", "has space in it 123", "x".repeat(200), 12345]) {
      expect(idempotencyKeyOf(bad)).toBeUndefined();
    }
  });
});

describe("activationFor (live e-invoicing activation)", () => {
  it("no provider: connect one (XML preparation still works)", () => {
    expect(activationFor(false, null)).toMatchObject({
      state: "no_provider",
      nextStep: "connect_provider",
    });
  });

  it("a provider without a linked entity: finish the linking", () => {
    expect(activationFor(true, null)).toMatchObject({
      state: "not_connected",
      nextStep: "complete_emaratax",
    });
  });

  it("each known entity status has its own next step; active has none", () => {
    expect(activationFor(true, "reserved").nextStep).toBe("complete_emaratax");
    expect(activationFor(true, "pending").nextStep).toBe("wait_for_provider");
    expect(activationFor(true, "inactive").nextStep).toBe("relink_provider");
    expect(activationFor(true, "active")).toMatchObject({ state: "active", nextStep: null });
  });

  it("an unrecognised status is an actionable 'unknown' state, not an error or a blank", () => {
    for (const odd of ["suspended", "ACTIVE_PENDING", "", "???"]) {
      const a = activationFor(true, odd);
      expect(a.state, odd).toBe("unknown");
      expect(a.nextStep, odd).toBe("contact_support");
      expect(a.fixHref).toBe("/settings/einvoicing");
    }
  });
});
