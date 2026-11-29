/**
 * T-069: obligations the user dismissed ("not applicable") must not count as due in the
 * audit-readiness VAT and corporate tax checks. Behaviour test over computeAuditReadiness with
 * the database pool stubbed (the bank/invoice queries are irrelevant to the VAT/CT ratios).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/db")>()),
  pool: { query: vi.fn(async () => ({ rows: [{}] })) },
}));

vi.mock("../../server/services/period-lock.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/period-lock.service")>()),
  getEffectiveLock: vi.fn(async () => null),
}));

import { computeAuditReadiness } from "../../server/routes/compliance-dashboard.routes";
import type { CalendarRow } from "../../server/services/compliance-obligations.service";

function row(obligationType: string, status: string, dueDate: string): CalendarRow {
  return { obligationType, status, dueDate } as unknown as CalendarRow;
}

const now = new Date("2027-01-10T08:00:00Z");

describe("T-069 audit readiness ignores dismissed obligations", () => {
  it("does not count dismissed past-due VAT or CT rows as due", async () => {
    const rows = [
      row("vat_return", "completed", "2026-10-28"),
      row("vat_return", "dismissed", "2026-07-28"),
      row("corporate_tax_return", "dismissed", "2026-09-30"),
    ];
    const { checks } = await computeAuditReadiness("c1", rows, now);
    const vat = checks.find((c) => c.key === "vat_returns")!;
    const ct = checks.find((c) => c.key === "corporate_tax_returns")!;
    expect(vat.status).toBe("pass");
    expect(ct.status).toBe("not_applicable");
  });

  it("still counts an open past-due row as due", async () => {
    const rows = [
      row("vat_return", "completed", "2026-10-28"),
      row("vat_return", "overdue", "2026-07-28"),
      row("vat_return", "dismissed", "2026-04-28"),
    ];
    const { checks } = await computeAuditReadiness("c1", rows, now);
    const vat = checks.find((c) => c.key === "vat_returns")!;
    expect(vat.status).toBe("partial");
  });
});
