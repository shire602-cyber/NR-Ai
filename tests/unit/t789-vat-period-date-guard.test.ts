import { describe, expect, it } from "vitest";
import { computeVat201 } from "../../server/tax/vat-engine";
import { DomainError } from "../../server/errors";

// T-789: the from/to contract is YYYY-MM-DD only; the guard runs before any database access.
describe("computeVat201 period date guard", () => {
  const base = { companyId: "00000000-0000-0000-0000-000000000000" };
  const bad: Array<[string, unknown, unknown]> = [
    ["Date objects", new Date("2026-01-01"), new Date("2026-03-31")],
    ["ISO timestamps", "2026-01-01T00:00:00.000Z", "2026-03-31T23:59:59.999Z"],
    ["slashes", "2026/01/01", "2026-03-31"],
    ["empty to", "2026-01-01", ""],
    ["undefined from", undefined, "2026-03-31"],
    ["2026-02-30", "2026-02-30", "2026-03-31"],
    ["2026-13-01", "2026-01-01", "2026-13-01"],
    ["2026-02-29 (not a leap year)", "2026-02-29", "2026-03-31"],
  ];

  it.each(bad)("rejects %s with VAT_PERIOD_DATE_INVALID", async (_label, from, to) => {
    const err = await computeVat201({ ...base, from, to } as never).catch((e) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("VAT_PERIOD_DATE_INVALID");
    expect((err as DomainError).statusCode).toBe(400);
  });
});
