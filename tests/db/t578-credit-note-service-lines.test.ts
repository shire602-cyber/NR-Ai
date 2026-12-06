/** T-578: a credit note against a fractional-quantity service line must issue and move no stock. */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

describe("T-578 credit note on service lines", () => {
  it("issues a credit note for 2.5 service hours and posts no inventory movement", async () => {
    const t = await h.createTenant();
    const pr = await t.as.post(`/api/companies/${t.company.id}/products`, {
      name: "Consulting hour",
      productType: "service",
      unitPrice: 200,
      costPrice: 0,
    });
    expect(pr.status, pr.text).toBe(200);
    const line = {
      description: "Consulting",
      quantity: 2.5,
      unitPrice: 200,
      vatRate: 5,
      productId: pr.body.id,
    };
    const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Acme LLC",
      date: dubaiToday(),
      lines: [line],
    });
    expect(c.status, c.text).toBe(200);
    const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    const cn = await t.as.post(`/api/companies/${t.company.id}/invoices/${c.body.id}/credit-note`, {
      lines: [line],
    });
    expect(cn.status, cn.text).toBe(201);
    const moves = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM inventory_movements WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(moves[0].n)).toBe(0);
  });
});
