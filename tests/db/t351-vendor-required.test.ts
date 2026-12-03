/**
 * T-351: a bill (and so a debit note on it) needs a resolvable party. A TRN with no matching
 * vendor and no name (reachable through service callers that skip the HTTP validator) is refused
 * with 422 VENDOR_REQUIRED and no bill row is written.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
// Imported after the harness starts: the service binds the DB pool at module load, which must
// see the harness DATABASE_URL (the PGlite fallback included).
const createBill = async (args: Record<string, unknown>) =>
  (await import("../../server/services/bill-payment.service")).createBill(args as never);
const TRN = "100222333400003";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

const input = (extra: Record<string, unknown>) =>
  ({
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: "2026-01-20",
    due_date: "2026-12-31",
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 100, vat_rate: 5 }],
    ...extra,
  }) as never;

const count = async (companyId: string) =>
  (
    await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM vendor_bills WHERE company_id = $1`,
      [companyId]
    )
  )[0].n;

describe("T-351 vendor required", () => {
  it("refuses a TRN-only unknown vendor with 422 and writes no bill", async () => {
    const t = await h.createTenant();
    const before = await count(t.company.id);
    const err = await createBill({
      companyId: t.company.id,
      actorId: t.user.id,
      input: input({ vendor_trn: TRN }),
    }).then(
      () => null,
      (e: { statusCode?: number; code?: string }) => e
    );
    expect(err?.code).toBe("VENDOR_REQUIRED");
    expect(err?.statusCode).toBe(422);
    expect(await count(t.company.id)).toBe(before);
  });

  it("refuses a new bill with no vendor field at all with 422", async () => {
    const t = await h.createTenant();
    const before = await count(t.company.id);
    const err = await createBill({
      companyId: t.company.id,
      actorId: t.user.id,
      input: input({}),
    }).then(
      () => null,
      (e: { statusCode?: number; code?: string }) => e
    );
    expect(err?.code).toBe("VENDOR_REQUIRED");
    expect(err?.statusCode).toBe(422);
    expect(await count(t.company.id)).toBe(before);
  });

  it("accepts a TRN that matches a known vendor and a named vendor", async () => {
    const t = await h.createTenant();
    const v = await t.as.post(`${base(t)}/vendors`, { name: "Known Vendor", trn: TRN });
    expect(v.status, v.text).toBeLessThan(300);
    const ok = await createBill({
      companyId: t.company.id,
      actorId: t.user.id,
      input: input({ vendor_trn: TRN }),
    });
    const [row] = await h.sql<{ vendor_id: string | null; vendor_name: string }>(
      `SELECT vendor_id, vendor_name FROM vendor_bills WHERE company_id = $1`,
      [t.company.id]
    );
    expect(ok).toBeTruthy();
    expect(row.vendor_id).toBeTruthy();
    expect(row.vendor_name).toBe("Known Vendor");
    const named = await t.as.post(
      `${base(t)}/bills`,
      JSON.parse(JSON.stringify({ ...(input({}) as object), vendor_name: "Free Text Co" }))
    );
    expect(named.status, named.text).toBe(200);
  });
});
