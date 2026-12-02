/**
 * [T-216] Follow-ups to T-201b (issue-time official tax-point rate):
 *  1. a scheduler auto-issue that replaces the draft's rate writes the same audit row as the routes;
 *  2. issue refuses to clear e-invoice XML once the document already went to the provider.
 */
import { describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

const COMPANY = {
  trn_vat_number: "100123456700003",
  legal_name: "Pearl Trading L.L.C.",
  address_street: "Office 1204, Al Saqr Tower",
  address_city: "Dubai",
  address_country: "AE",
  emirate: "dubai",
  trade_licence_no: "CN-1234567",
  trade_licence_authority: "Dubai Department of Economy and Tourism",
};

async function officialRate(currency: string, rate: number, date: string) {
  await h.sql(`DELETE FROM exchange_rates WHERE company_id IS NULL AND base_currency = $1`, [
    currency,
  ]);
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
     VALUES (NULL, $1, 'AED', $2, $3, 'cbuae')`,
    [currency, rate, date]
  );
}

async function auditRows(t: Tenant, entityId: string) {
  const rows = await h.sql<{ action: string; user_id: string | null; details: unknown }>(
    `SELECT action, user_id, details FROM audit_logs
      WHERE company_id = $1 AND resource_type = 'invoice' AND resource_id = $2`,
    [t.company.id, entityId]
  );
  return rows.map((r) => ({
    ...r,
    details: typeof r.details === "string" ? JSON.parse(r.details) : r.details,
  }));
}

describe("[T-216] scheduler auto-issue audits the rate override", () => {
  it("a foreign-currency recurring invoice issued at the official rate writes the audit row", async () => {
    const day = "2031-06-10";
    await officialRate("EUR", 4.2, day);
    const t = await h.createTenant({ companyColumns: COMPANY });
    // The draft is generated at the company's own manual rate; issue replaces it with the official one.
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'EUR', 'AED', 4.0, $2, 'manual')`,
      [t.company.id, day]
    );
    const created = await t.as.post(`/api/companies/${t.company.id}/recurring-invoices`, {
      customerName: "Acme Gulf FZ-LLC",
      frequency: "monthly",
      startDate: day,
      currency: "EUR",
      autoIssue: true,
      lines: [{ description: "Retainer", quantity: 1, unitPrice: 1000, vatRate: 0.05 }],
    });
    expect(created.status, created.text).toBe(200);
    await h.sql(`UPDATE recurring_invoices SET next_run_date = $2 WHERE id = $1`, [
      created.body.id,
      day,
    ]);

    const thaw = freezeTime(`${day}T06:00:00Z`);
    try {
      const { generateDueRecurringInvoices } =
        await import("../../server/services/scheduler.service");
      await generateDueRecurringInvoices();
    } finally {
      thaw();
    }

    const [inv] = await h.sql<{ id: string; status: string; rate: string }>(
      `SELECT id, status, exchange_rate::text AS rate FROM invoices WHERE company_id = $1`,
      [t.company.id]
    );
    expect(inv.status).not.toBe("draft");
    expect(Number(inv.rate)).toBe(4.2);
    const audits = (await auditRows(t, inv.id)).filter((a) => a.action === "invoice.status_change");
    expect(audits).toHaveLength(1);
    expect(audits[0].user_id).toBeNull();
    expect(audits[0].details.after.rateOverride).toMatchObject({
      from: 4,
      to: 4.2,
      source: "cbuae",
    });
    expect(audits[0].details.recurringInvoiceId).toBe(created.body.id);
  });
});

describe("[T-216] issue refuses to clear XML of a submitted e-invoice", () => {
  it("a draft whose einvoice_status is submitted is not issued at a changed rate", async () => {
    await officialRate("CHF", 4.5, dubaiToday());
    const t = await h.createTenant({ companyColumns: COMPANY });
    const contact = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
      name: "Acme Gulf FZ-LLC",
      trnNumber: "100765432100003",
      address: "Building 7, Dubai Internet City",
      city: "Dubai",
      emirate: "dubai",
      country: "AE",
    });
    expect(contact.status, contact.text).toBeLessThan(300);
    const created = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Acme Gulf FZ-LLC",
      customerTrn: "100765432100003",
      contactId: contact.body.id,
      date: dubaiToday(),
      paymentTerms: "net30",
      currency: "CHF",
      exchangeRate: 4.4,
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Widgets", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(created.status, created.text).toBe(200);
    const id = created.body.id as string;
    const gen = await t.as.post(`/api/invoices/${id}/generate-einvoice`, {});
    expect(gen.status, gen.text).toBe(200);
    await h.sql(`UPDATE invoices SET einvoice_status = 'submitted' WHERE id = $1`, [id]);

    const snapshot = async () =>
      (
        await h.sql<Record<string, unknown>>(
          `SELECT status, exchange_rate::text AS rate, base_currency_amount::text AS base,
                  einvoice_status, einvoice_xml, einvoice_hash FROM invoices WHERE id = $1`,
          [id]
        )
      )[0];
    const before = await snapshot();
    expect(before.einvoice_xml).toBeTruthy();

    const issued = await t.as.patch(`/api/invoices/${id}/status`, { status: "sent" });
    expect(issued.status, issued.text).toBe(409);

    expect(await snapshot()).toEqual(before);
    const entries = await h.sql(`SELECT id FROM journal_entries WHERE company_id = $1`, [
      t.company.id,
    ]);
    expect(entries).toHaveLength(0);
  });
});
