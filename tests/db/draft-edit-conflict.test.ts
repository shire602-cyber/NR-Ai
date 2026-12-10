/**
 * Draft edit conflict: two tabs (or people) editing one draft invoice must not silently overwrite
 * each other. GET /api/invoices/:id and a successful PUT return `draftFingerprint`; a PUT that
 * sends it back is refused (409 DRAFT_CHANGED, nothing written) when the stored draft changed.
 * No fingerprint = today's behaviour. Issued/deleted drafts are refused as before.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const line = (over: Record<string, unknown> = {}) => ({
  description: "Service",
  quantity: 2,
  unitPrice: 100,
  vatRate: 0.05,
  ...over,
});

async function createDraft(t: Tenant, over: Record<string, unknown> = {}) {
  const r = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Conflict Customer",
    date: dubaiToday(),
    placeOfSupplyEmirate: "dubai",
    lines: [line()],
    ...over,
  });
  expect(r.status, r.text).toBe(200);
  return r.body.id as string;
}

/** What the editor does: read, then save the same values back with the fingerprint it holds. */
function asBody(inv: any, over: Record<string, unknown> = {}) {
  return {
    customerName: inv.customerName,
    customerTrn: inv.customerTrn,
    date: String(inv.date).slice(0, 10),
    dueDate: inv.dueDate ? String(inv.dueDate).slice(0, 10) : null,
    paymentTerms: inv.paymentTerms,
    notes: inv.notes,
    currency: inv.currency,
    ...(inv.currency !== "AED" ? { exchangeRate: inv.exchangeRate } : {}),
    lines: inv.lines.map((l: any) => ({
      description: l.description,
      quantity: Number(l.quantity),
      unitPrice: Number(l.unitPrice),
      vatRate: Number(l.vatRate),
      vatSupplyType: l.vatSupplyType,
      ...(l.discountType ? { discountType: l.discountType, discountValue: l.discountValue } : {}),
      ...(l.costCenterId ? { costCenterId: l.costCenterId } : {}),
    })),
    ...over,
  };
}

describe("draft edit conflict", () => {
  it("open, save, save again works for many kinds of draft", async () => {
    const t = await h.createTenant();
    const cc = await t.as.post(`${base(t)}/cost-centers`, { code: "P01", name: "Project 01" });
    expect(cc.status, cc.text).toBe(201);
    const kinds: Record<string, Record<string, unknown>> = {
      plain: {},
      foreign: { currency: "USD", exchangeRate: 3.6725 },
      lineDiscount: {
        lines: [line({ discountType: "percent", discountValue: 12.5 }), line({ unitPrice: 33.33 })],
      },
      documentDiscount: { discountType: "amount", discountValue: 15 },
      mixedVat: {
        lines: [
          line(),
          line({ description: "Zero", vatRate: 0, vatSupplyType: "zero_rated" }),
          line({ description: "Exempt", vatRate: 0, vatSupplyType: "exempt" }),
        ],
      },
      reverseCharge: { reverseCharge: true },
      costCentre: { lines: [line({ costCenterId: cc.body.id })] },
      emptyNotesAndDates: { notes: "", dueDate: null, supplyDate: dubaiToday() },
      arabicLanguage: { documentLanguage: "ar", notes: "ملاحظة" },
    };
    for (const [name, over] of Object.entries(kinds)) {
      const id = await createDraft(t, over);
      const opened = await t.as.get(`/api/invoices/${id}`);
      expect(opened.body.draftFingerprint, name).toMatch(/^[0-9a-f]{64}$/);
      const first = await t.as.put(`/api/invoices/${id}`, {
        ...asBody(opened.body),
        draftFingerprint: opened.body.draftFingerprint,
      });
      expect(first.status, `${name}: ${first.text}`).toBe(200);
      // Saving unchanged values does not change the fingerprint, and a read agrees with the save.
      expect(first.body.draftFingerprint, name).toBe(opened.body.draftFingerprint);
      const reread = await t.as.get(`/api/invoices/${id}`);
      expect(reread.body.draftFingerprint, name).toBe(first.body.draftFingerprint);
      const second = await t.as.put(`/api/invoices/${id}`, {
        ...asBody(reread.body, { notes: "edited " + name }),
        draftFingerprint: first.body.draftFingerprint,
      });
      expect(second.status, `${name}: ${second.text}`).toBe(200);
      expect(second.body.draftFingerprint, name).not.toBe(first.body.draftFingerprint);
    }
  });

  it("refuses a stale fingerprint, writes nothing, and the latest one then works", async () => {
    const t = await h.createTenant();
    const id = await createDraft(t);
    const opened = (await t.as.get(`/api/invoices/${id}`)).body;
    // Another tab saves first.
    const other = await t.as.put(`/api/invoices/${id}`, {
      ...asBody(opened, { customerName: "Other Tab" }),
      draftFingerprint: opened.draftFingerprint,
    });
    expect(other.status).toBe(200);
    const mine = await t.as.put(`/api/invoices/${id}`, {
      ...asBody(opened, { customerName: "My Tab" }),
      draftFingerprint: opened.draftFingerprint,
    });
    expect(mine.status).toBe(409);
    expect(mine.body.code).toBe("DRAFT_CHANGED");
    expect(mine.body.details.draftFingerprint).toBe(other.body.draftFingerprint);
    expect((await t.as.get(`/api/invoices/${id}`)).body.customerName).toBe("Other Tab");
    // "Save mine anyway": the fingerprint from the 409.
    const anyway = await t.as.put(`/api/invoices/${id}`, {
      ...asBody(opened, { customerName: "My Tab" }),
      draftFingerprint: mine.body.details.draftFingerprint,
    });
    expect(anyway.status, anyway.text).toBe(200);
    // A third change in between is refused again.
    await t.as.put(`/api/invoices/${id}`, { notes: "third" });
    const again = await t.as.put(`/api/invoices/${id}`, {
      ...asBody(opened, { customerName: "Mine Again" }),
      draftFingerprint: anyway.body.draftFingerprint,
    });
    expect(again.status).toBe(409);
  });

  it("a changed line is detected (lines are part of the fingerprint)", async () => {
    const t = await h.createTenant();
    const id = await createDraft(t);
    const opened = (await t.as.get(`/api/invoices/${id}`)).body;
    await t.as.put(`/api/invoices/${id}`, { lines: [line({ unitPrice: 999 })] });
    const r = await t.as.put(`/api/invoices/${id}`, {
      ...asBody(opened),
      draftFingerprint: opened.draftFingerprint,
    });
    expect(r.status).toBe(409);
  });

  it("without a fingerprint the last save wins, exactly as before", async () => {
    const t = await h.createTenant();
    const id = await createDraft(t);
    await t.as.put(`/api/invoices/${id}`, { customerName: "First" });
    const r = await t.as.put(`/api/invoices/${id}`, { customerName: "Second" });
    expect(r.status).toBe(200);
    expect(r.body.customerName).toBe("Second");
  });

  it("two saves with the same fingerprint at once: exactly one passes", async () => {
    const t = await h.createTenant();
    if (!h.concurrencySupported) return;
    const id = await createDraft(t);
    const opened = (await t.as.get(`/api/invoices/${id}`)).body;
    const save = (name: string) =>
      t.as.put(`/api/invoices/${id}`, {
        ...asBody(opened, { customerName: name }),
        draftFingerprint: opened.draftFingerprint,
      });
    const results = await Promise.all([save("A"), save("B")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200)!;
    expect((await t.as.get(`/api/invoices/${id}`)).body.customerName).toBe(
      winner.body.customerName
    );
  });

  it("a draft issued elsewhere is refused as before, whatever the fingerprint", async () => {
    const t = await h.createTenant();
    const id = await createDraft(t);
    const opened = (await t.as.get(`/api/invoices/${id}`)).body;
    const sent = await t.as.patch(`/api/invoices/${id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const r = await t.as.put(`/api/invoices/${id}`, {
      ...asBody(opened, { customerName: "Too late" }),
      draftFingerprint: opened.draftFingerprint,
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("INVOICE_ISSUED_IMMUTABLE");
    const issued = (await t.as.get(`/api/invoices/${id}`)).body;
    expect(issued.draftFingerprint).toBeNull();
    expect(issued.customerName).toBe("Conflict Customer");
  });

  it("a draft deleted elsewhere is a 404 and is never recreated", async () => {
    const t = await h.createTenant();
    const id = await createDraft(t);
    const opened = (await t.as.get(`/api/invoices/${id}`)).body;
    expect((await t.as.delete(`/api/invoices/${id}`)).status).toBe(200);
    const r = await t.as.put(`/api/invoices/${id}`, {
      ...asBody(opened),
      draftFingerprint: opened.draftFingerprint,
    });
    expect(r.status).toBe(404);
    const rows = await h.sql(`SELECT id FROM invoices WHERE id = $1`, [id]);
    expect(rows).toHaveLength(0);
  });

  it("another company's draft is a plain 404 that reveals no fingerprint", async () => {
    const t = await h.createTenant();
    const other = await h.createSecondTenant();
    const id = await createDraft(t);
    const opened = (await t.as.get(`/api/invoices/${id}`)).body;
    await t.as.put(`/api/invoices/${id}`, { notes: "changed" });
    const r = await other.as.put(`/api/invoices/${id}`, {
      ...asBody(opened),
      draftFingerprint: opened.draftFingerprint,
    });
    expect(r.status).toBe(404);
    expect(r.text).not.toContain("draftFingerprint");
    expect((await other.as.get(`/api/invoices/${id}`)).status).toBe(404);
  });
});

describe("draft fingerprint line order", () => {
  it("the same lines in another stored order give the same fingerprint (duplicates kept)", async () => {
    const t = await h.createTenant();
    const id = await createDraft(t, {
      lines: [line(), line({ description: "Other", unitPrice: 7 }), line()],
    });
    const before = (await t.as.get(`/api/invoices/${id}`)).body.draftFingerprint;
    const rows = await h.sql<{ id: string }>(`SELECT id FROM invoice_lines WHERE invoice_id = $1`, [
      id,
    ]);
    // Re-insert every line in reverse physical order.
    await h.sql(
      `WITH old AS (DELETE FROM invoice_lines WHERE invoice_id = $1 RETURNING *)
       INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, vat_rate, vat_supply_type, discount_amount, margin_scheme)
       SELECT invoice_id, description, quantity, unit_price, vat_rate, vat_supply_type, discount_amount, margin_scheme
         FROM old ORDER BY description DESC, id`,
      [id]
    );
    expect(rows).toHaveLength(3);
    const after = (await t.as.get(`/api/invoices/${id}`)).body.draftFingerprint;
    expect(after).toBe(before);
    // A removed duplicate is still a change.
    await h.sql(
      `DELETE FROM invoice_lines WHERE id = (SELECT id FROM invoice_lines WHERE invoice_id = $1 AND description = 'Service' LIMIT 1)`,
      [id]
    );
    expect((await t.as.get(`/api/invoices/${id}`)).body.draftFingerprint).not.toBe(before);
  });
});
