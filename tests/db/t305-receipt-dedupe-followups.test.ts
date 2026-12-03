/**
 * T-305: follow-ups to T-302.
 *
 *   (a) two concurrent runAutopilot calls (reuse flag) on one (company, hash) with auto-post on
 *       create one receipt and exactly one journal entry
 *   (b) POST /api/ai/autopilot/process on a file the company already captured returns the existing
 *       receipt with a localized "already captured" outcome and posts nothing more
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

const MERCHANT = "Acme Stationers";
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

// Same setup as t141-autopilot-vat: autopilot on plus a trusted rule so the receipt auto-posts.
async function autopilotTenant(): Promise<Tenant> {
  const t = await h.createTenant();
  await h.sql(`UPDATE companies SET classifier_config = $2::jsonb WHERE id = $1`, [
    t.company.id,
    JSON.stringify({ mode: "hybrid", accuracyThreshold: 0.8, autopilotEnabled: true }),
  ]);
  await h.sql(
    `UPDATE accounts SET name_en = 'Office Supplies' WHERE company_id = $1 AND code = $2`,
    [t.company.id, "5000"]
  );
  const expense = await accountByCode(t, "5000");
  await h.sql(
    `INSERT INTO ai_company_rules
       (company_id, merchant_pattern, account_id, times_applied, times_accepted, confidence, is_active)
     VALUES ($1, $2, $3, 10, 10, 0.95, true)`,
    [t.company.id, MERCHANT, expense.id]
  );
  return t;
}

const today = () => new Date().toISOString().slice(0, 10);
const ocr = {
  merchant: MERCHANT,
  amount: 100,
  vatAmount: 5,
  total: 105,
  currency: "AED",
  supplierTrn: "100200000000003",
};

const receiptsOf = (companyId: string) =>
  h.sql<{ id: string; journal_entry_id: string | null }>(
    "SELECT id, journal_entry_id FROM receipts WHERE company_id = $1",
    [companyId]
  );
const entriesFor = (companyId: string, receiptId: string) =>
  h.sql<{ id: string }>(
    "SELECT id FROM journal_entries WHERE company_id = $1 AND source = 'receipt' AND source_id = $2",
    [companyId, receiptId]
  );

describe("[T-305] receipt dedupe follow-ups", () => {
  it("(a) concurrent auto-posting autopilot runs on one hash post exactly one entry", async () => {
    const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");
    const t = await autopilotTenant();
    const input = {
      ...ocr,
      date: today(),
      contentSha256: "b".repeat(64),
      reuseExistingByContentSha256: true,
    };

    const results = await Promise.all([
      runAutopilot(t.company.id, t.user.id, input),
      runAutopilot(t.company.id, t.user.id, input),
    ]);

    const winners = results.filter((r) => !r.alreadyExisted);
    expect(winners).toHaveLength(1);
    expect(winners[0].autoPosted, JSON.stringify(winners[0])).toBe(true);
    const rows = await receiptsOf(t.company.id);
    expect(rows).toHaveLength(1);
    expect(results.map((r) => r.receiptId)).toEqual([rows[0].id, rows[0].id]);
    expect(await entriesFor(t.company.id, rows[0].id)).toHaveLength(1);
    expect(rows[0].journal_entry_id).toBe(winners[0].journalEntryId);
  });

  it("(b) the manual autopilot route returns the existing receipt, localized, without reposting", async () => {
    const t = await autopilotTenant();
    const url = "/api/ai/autopilot/process";
    // The route takes no supplier TRN, so use a VAT 0 receipt: that one auto-posts (as in t141).
    const body = {
      companyId: t.company.id,
      ocr: {
        merchant: MERCHANT,
        amount: 100,
        vatAmount: 0,
        total: 100,
        date: today(),
        imageData: PNG,
      },
    };

    const first = await t.as.post(url, body);
    expect(first.status, first.text).toBe(200);
    expect(first.body.alreadyExisted).toBeFalsy();
    expect(first.body.autoPosted).toBe(true);

    const en = await t.as.post(url, body);
    expect(en.status, en.text).toBe(200);
    expect(en.body).toMatchObject({
      alreadyExisted: true,
      receiptId: first.body.receiptId,
      code: "RECEIPT_ALREADY_CAPTURED",
      autoPosted: false,
      journalEntryId: null,
    });
    expect(en.body.message).toMatch(/already captured/i);

    const ar = await t.as.post(url, body, { headers: { "Accept-Language": "ar" } });
    expect(ar.status, ar.text).toBe(200);
    expect(ar.body.code).toBe("RECEIPT_ALREADY_CAPTURED");
    expect(ar.body.message).toMatch(/[؀-ۿ]/);
    expect(ar.body.message).not.toMatch(/already captured/i);

    expect(await receiptsOf(t.company.id)).toHaveLength(1);
    expect(await entriesFor(t.company.id, first.body.receiptId)).toHaveLength(1);
  });
});
