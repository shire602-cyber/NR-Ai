/**
 * T-582: the signed-in client-portal invoice PDF shows the real amount due.
 *
 * GET /api/client-portal/invoices/:id/pdf used to call generateInvoicePDF without options, so a
 * partly paid invoice printed its full total as AMOUNT DUE while the portal list showed the
 * remaining balance. It now uses invoicePdfOptions (settlement rule), like the share-link portal.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { pdfToText } from "../unit/pdf-test-helpers";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();

describe("T-582 client-portal invoice PDF amount due", () => {
  it("a partly paid invoice's portal PDF shows the remaining balance, not the full total", async () => {
    const t = await h.createTenant({ emailVerified: true });
    const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
      name: "Partial Payer",
    });
    expect(c.status, c.text).toBeLessThan(300);
    const contactId = c.body.id as string;
    // 1,000 + 5% VAT = 1,050 total.
    const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      contactId,
      date: dubaiIso(new Date()),
      lines: [{ description: "Service", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const bank = await h.sql(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1020'`, [
      t.company.id,
    ]);
    const pay = await t.as.post(`/api/companies/${t.company.id}/invoices/${inv.body.id}/payments`, {
      date: dubaiIso(new Date()),
      method: "bank",
      paymentAccountId: bank[0].id,
      amount: 450,
    });
    expect(pay.status, pay.text).toBeLessThan(300);

    // Bind a portal user to the contact (the grant lives in customer_portal_accounts only).
    const pu = await h.createSecondTenant({ userType: "client_portal" });
    await h.sql("UPDATE users SET email_verified = true WHERE id = $1", [pu.user.id]);
    await h.sql(
      `INSERT INTO customer_portal_accounts (company_id, contact_id, user_id) VALUES ($1, $2, $3)`,
      [t.company.id, contactId, pu.user.id]
    );

    const list = await pu.as.get("/api/client-portal/invoices");
    expect(list.status, list.text).toBe(200);
    expect(list.body.find((i: { id: string }) => i.id === inv.body.id).amountDue).toBe(600);

    const res = await fetch(`${h.baseUrl}/api/client-portal/invoices/${inv.body.id}/pdf`, {
      headers: { Authorization: `Bearer ${pu.token}` },
    });
    expect(res.status).toBe(200);
    const text = (await pdfToText(Buffer.from(await res.arrayBuffer()))).replace(/\s+/g, " ");
    // Label and value order in the extracted text depends on the PDF text runs (local and CI differ),
    // so assert each label and each value separately instead of as one adjacent string.
    expect(text).toContain("Amount due");
    expect(text).toContain("Payments received");
    expect(text).toContain("AED 600.00");
    expect(text).toContain("−AED 450.00");
  });
});
