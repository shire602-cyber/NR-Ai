import { describe, expect, it } from "vitest";
import { isQuoteExpired } from "../../client/src/lib/quote-expiry";

// 10:00 in Dubai on 1 April 2026.
const MID_DAY_DUBAI = new Date("2026-04-01T06:00:00.000Z");

describe("isQuoteExpired (customer portal)", () => {
  it("is valid through the whole Dubai expiry day, whichever way the date is stored", () => {
    expect(isQuoteExpired("2026-04-01", MID_DAY_DUBAI)).toBe(false);
    expect(isQuoteExpired("2026-04-01T00:00:00Z", MID_DAY_DUBAI)).toBe(false);
    expect(isQuoteExpired("2026-03-31T20:00:00Z", MID_DAY_DUBAI)).toBe(false);
    expect(isQuoteExpired("2026-03-31", MID_DAY_DUBAI)).toBe(true);
    expect(isQuoteExpired("2026-03-31T00:00:00Z", MID_DAY_DUBAI)).toBe(true);
    expect(isQuoteExpired("2026-03-30T20:00:00Z", MID_DAY_DUBAI)).toBe(true);
  });

  it("expires once the Dubai day rolls over (00:30 Dubai on 2 April)", () => {
    expect(isQuoteExpired("2026-04-01", new Date("2026-04-01T20:30:00Z"))).toBe(true);
  });

  it("a quote with no expiry date never expires", () => {
    expect(isQuoteExpired(null, MID_DAY_DUBAI)).toBe(false);
    expect(isQuoteExpired(undefined, MID_DAY_DUBAI)).toBe(false);
    expect(isQuoteExpired("", MID_DAY_DUBAI)).toBe(false);
  });
});
