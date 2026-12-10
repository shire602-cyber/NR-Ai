/**
 * T-059: the firm command-center batch VAT calc reads computeVat201 for each client's own VAT
 * period (boxes 12/13/14, box 14 signed) instead of summing paid-invoice headers by createdAt.
 */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const PERIOD = { from: "2026-04-01", to: "2026-06-30" };

async function firmClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  const id = r.body.id as string;
  await h.sql(`UPDATE companies SET emirate = 'dubai', base_currency = 'AED' WHERE id = $1`, [id]);
  return id;
}

async function accountId(companyId: string, code: string) {
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code]
  );
  expect(row, `account ${code}`).toBeDefined();
  return row.id;
}

async function issueInvoice(owner: Tenant, companyId: string, unitPrice: number) {
  const draft = await owner.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "Customer",
    placeOfSupplyEmirate: "dubai",
    date: "2026-05-10",
    supplyDate: "2026-05-10",
    currency: "AED",
    lines: [{ description: "Item", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await owner.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id as string;
}

async function postReceipt(owner: Tenant, companyId: string, amount: number, vatAmount: number) {
  const r = await owner.as.post(`/api/companies/${companyId}/receipts`, {
    merchant: "Supplier LLC",
    date: "2026-05-15",
    amount,
    vatAmount,
    currency: "AED",
    category: "Office Supplies",
  });
  expect(r.status, r.text).toBeLessThan(300);
  const p = await owner.as.post(`/api/receipts/${r.body.id}/post`, {
    accountId: await accountId(companyId, "5000"),
    paymentAccountId: await accountId(companyId, "1020"),
  });
  expect(p.status, p.text).toBe(200);
}

async function rowsFor(companyIds: string[]) {
  const { computeBatchVatRows } = await import("../../server/services/firm/batch-vat.service");
  const { db } = await import("../../server/db");
  const { companies } = await import("../../shared/schema");
  const { inArray } = await import("drizzle-orm");
  const cs = await db.select().from(companies).where(inArray(companies.id, companyIds));
  const rows = await computeBatchVatRows(cs, { period: PERIOD });
  return new Map(rows.map((r) => [r.companyId, r]));
}

describe("T-059 command-center batch VAT uses computeVat201", () => {
  it("reports boxes 12/13/14, a refund as a negative box 14, and incompleteness with its code", async () => {
    const owner = await h.createTenant({ name: "CC Vat Firm", firmRole: "firm_owner" });
    const sale = await firmClient(owner, "CC Vat Sale");
    const refund = await firmClient(owner, "CC Vat Refund");
    const broken = await firmClient(owner, "CC Vat Incomplete");

    // 1,000 sale at 5% = 50 output; 400 purchase with 20 VAT = 20 input. The invoice is only
    // sent (not paid), which the old paid-by-createdAt sum ignored.
    await issueInvoice(owner, sale, 1000);
    await postReceipt(owner, sale, 400, 20);
    // Input VAT only: a refund position (box 14 = -20), which the old code floored at 0.
    await postReceipt(owner, refund, 400, 20);
    const bad = await issueInvoice(owner, broken, 1000);
    await h.sql(`UPDATE invoices SET place_of_supply_emirate = NULL WHERE id = $1`, [bad]);

    const rows = await rowsFor([sale, refund, broken]);
    const s = rows.get(sale)!;
    expect(s).toMatchObject({ outputVat: 50, inputVat: 20, netPayable: 30, complete: true });
    expect(s.period).toEqual(PERIOD);
    expect(rows.get(refund)).toMatchObject({ outputVat: 0, inputVat: 20, netPayable: -20 });
    const b = rows.get(broken)!;
    expect(b.complete).toBe(false);
    expect(b.issues).toContain("EMIRATE_MISSING");
  });

  it("matches box 14 of the engine for the same period", async () => {
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const owner = await h.createTenant({ name: "CC Vat Engine Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "CC Vat Engine");
    await issueInvoice(owner, id, 1000);
    const engine = await computeVat201({
      companyId: id,
      ...PERIOD,
      allowIncomplete: true,
      includeGroup: false,
    });
    const row = (await rowsFor([id])).get(id)!;
    expect(row.netPayable).toBe(engine.boxes.box14PayableTax);
    expect(row.outputVat).toBe(50);
  });

  it("serves POST /batch/vat-calculate with per-row period and the requested top-level period", async () => {
    const owner = await h.createTenant({ name: "CC Vat Http Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "CC Vat Http");
    await issueInvoice(owner, id, 1000);
    await postReceipt(owner, id, 400, 20);

    // The routes are NR-gated in production; mount them with a real firm context like the MFA test.
    const { resolveFirmContext } = await import("../../server/services/firm/scope");
    const context = await resolveFirmContext(owner.user);
    const { registerFirmCommandCenterRoutes } =
      await import("../../server/routes/firm-command-center.routes");
    const rbac = await import("../../server/middleware/rbac");
    const app = express();
    app.use(express.json());
    const gate = vi.spyOn(rbac, "requireFirmAdmin").mockReturnValueOnce((_req, res, next) => {
      res.locals.firmContext = context;
      next();
    });
    try {
      registerFirmCommandCenterRoutes(app);
    } finally {
      gate.mockRestore();
    }
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const post = async (body: unknown) => {
        const r = await fetch(
          `http://127.0.0.1:${port}/api/firm/command-center/batch/vat-calculate`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        );
        return { status: r.status, body: await r.json() };
      };

      const own = await post({ companyIds: [id] });
      expect(own.status).toBe(200);
      expect(own.body.period).toBeNull();
      expect(own.body.results).toHaveLength(1);
      // Each client's own last ended VAT period (ISO dates), not the calendar quarter.
      expect(own.body.results[0].period.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(own.body.results[0].period.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const q2 = await post({ companyIds: [id], period: "Q2 2026" });
      expect(q2.status).toBe(200);
      expect(q2.body.period).toEqual(PERIOD);
      expect(q2.body.results[0]).toMatchObject({
        companyId: id,
        period: PERIOD,
        outputVat: 50,
        inputVat: 20,
        netPayable: 30,
        complete: true,
      });
    } finally {
      server.close();
    }
  });
});

describe("command-center dashboard VAT liability summary", () => {
  it("VAT liability reports zero and no-saved-return count when no return is saved", async () => {
    const owner = await h.createTenant({ name: "CC Vat Empty Firm", firmRole: "firm_owner" });
    await firmClient(owner, "CC Vat No Return");

    const cc = await owner.as.get("/api/firm/command-center/dashboard?skipCache=true");
    expect(cc.status, cc.text).toBe(200);
    expect(cc.body.summary.vatLiabilityReturnCount).toBe(0);
    expect(cc.body.summary.totalVatLiability).toBe(0);
  });

  it("counts two saved unfiled returns and sums payable tax only", async () => {
    const owner = await h.createTenant({ name: "CC Vat Saved Firm", firmRole: "firm_owner" });
    const payable = await firmClient(owner, "CC Vat Saved Payable");
    const refund = await firmClient(owner, "CC Vat Saved Refund");

    try {
      await h.sql(
        `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status,
                                  box14_payable_tax, created_by)
         VALUES ($1, '2026-01-01', '2026-03-31', '2026-04-28', 'draft', 12000, $3),
                ($2, '2026-01-01', '2026-03-31', '2026-04-28', 'draft', -5000, $3)`,
        [payable, refund, owner.user.id]
      );
      await h.sql(
        `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status,
                                  fta_reference_number, box14_payable_tax, created_by)
         VALUES ($1, '2025-10-01', '2025-12-31', '2026-01-28', 'filed', 'FTA-2025-Q4', 9999, $2)`,
        [payable, owner.user.id]
      );

      const cc = await owner.as.get("/api/firm/command-center/dashboard?skipCache=true");
      expect(cc.status, cc.text).toBe(200);
      expect(cc.body.summary.vatLiabilityReturnCount).toBe(2);
      expect(cc.body.summary.totalVatLiability).toBe(12000);
    } finally {
      await h.sql(`DELETE FROM vat_returns WHERE company_id IN ($1, $2)`, [payable, refund]);
    }
  });
});
