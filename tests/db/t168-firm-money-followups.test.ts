/**
 * T-168: firm money and FX follow-ups.
 *
 * - A client with no FX rate whose only invoice is not yet due: each firm screen counts the
 *   unknowns of the exact total it labels (overview = overdue A/R, command centre = outstanding A/R).
 * - Firm bulk OCR resolves the company's own rate for a foreign-currency receipt; with no rate it
 *   stores base 0 and a NULL rate source ("rate never resolved"), never the face amount at rate 1.
 * - The CFO pack's month window follows UAE midnight (+4h), not UTC.
 */
import { expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

const { extract } = vi.hoisted(() => ({ extract: vi.fn() }));
vi.mock("../../server/services/ocr-provider-clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/ocr-provider-clients")>()),
  createOcrClients: () => ({ anthropic: { messages: { create: extract } }, openai: null }),
}));

const h = useHarness();

async function newClient(t: Tenant, name: string): Promise<string> {
  const r = await t.as.post("/api/firm/clients", {
    name,
    trnVatNumber: "100000000000003",
    emirate: "dubai",
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

it("T-168: a no-rate client with only a not-yet-due invoice is unknown for open A/R, not overdue A/R", async () => {
  const owner = await h.createTenant({ name: "T168 AR Firm", firmRole: "firm_owner" });
  const jpy = await newClient(owner, "T168 Jpy Client");
  const future = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
  const draft = await owner.as.post(`/api/companies/${jpy}/invoices`, {
    customerName: "T168 Customer",
    date: new Date().toISOString().slice(0, 10),
    dueDate: future,
    placeOfSupplyEmirate: "dubai",
    lines: [
      {
        description: "Services",
        quantity: 1,
        unitPrice: 500,
        vatRate: 0,
        vatSupplyType: "zero_rated",
      },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await owner.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [jpy]);

  // Overview card is "Overdue A/R": nothing is overdue (0 fils converts without a rate), so the
  // client is not an unknown overdue figure and the overview counts 0.
  const overview = await owner.as.get("/api/firm/overview");
  expect(overview.status, overview.text).toBe(200);
  expect(overview.body.overdueAr).toBe(0);
  expect(overview.body.unknownArCount).toBe(0);

  // Command centre card is "Outstanding A/R": the open balance has no rate, so it counts 1.
  const cc = await owner.as.get("/api/firm/command-center/dashboard?skipCache=true");
  expect(cc.status, cc.text).toBe(200);
  expect(cc.body.summary.totalOutstandingAr).toBe(0);
  expect(cc.body.summary.unknownArCount).toBe(1);

  // Value ops labels cash at risk (overdue), so it agrees with the overview on this client.
  const vo = await owner.as.get("/api/firm/value-ops");
  expect(vo.status, vo.text).toBe(200);
  expect(vo.body.summary.unknownArCount).toBe(0);
});

async function bulkOcr(
  owner: Tenant,
  companyId: string,
  imageData: string,
  ocr: Record<string, unknown>
) {
  extract.mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify(ocr) }] });
  const res = await owner.as.post("/api/firm/bulk/ocr", {
    items: [{ companyId, filename: "r.png", imageData }],
  });
  expect(res.status, res.text).toBe(200);
  expect(res.body.results[0].success, res.text).toBe(true);
  const [row] = await h.sql<{
    exchange_rate: string;
    exchange_rate_source: string | null;
    base_currency_amount: string;
    currency: string;
  }>(
    `SELECT exchange_rate, exchange_rate_source, base_currency_amount, currency
       FROM receipts WHERE id = $1`,
    [res.body.results[0].receiptId]
  );
  return row;
}

it("T-168: bulk OCR stores the company's own rate for a foreign receipt, and base 0 with no rate", async () => {
  const owner = await h.createTenant({ name: "T168 OCR Firm", firmRole: "firm_owner" });
  const client = await newClient(owner, "T168 Ocr Client");
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate_type, rate, date)
     VALUES ($1, 'USD', 'AED', 'spot', 3.6725, now() AT TIME ZONE 'UTC')`,
    [client]
  );

  // Resolved: 50 + 2.50 VAT USD at 3.6725 = 183.63 + 9.18 = 192.81 AED, source "lookup".
  const resolved = await bulkOcr(owner, client, "data:image/png;base64,AQID", {
    merchant: "Shop",
    subtotal: 50,
    vatAmount: 2.5,
    currency: "USD",
  });
  expect(resolved.currency).toBe("USD");
  expect(Number(resolved.exchange_rate)).toBeCloseTo(3.6725, 4);
  expect(resolved.exchange_rate_source).toBe("lookup");
  expect(Number(resolved.base_currency_amount)).toBeCloseTo(192.81, 2);

  // Unresolved: EUR has no rate for this company -> base 0, source NULL (rate never resolved).
  const unresolved = await bulkOcr(owner, client, "data:image/png;base64,BAUG", {
    merchant: "Shop",
    subtotal: 50,
    vatAmount: 2.5,
    currency: "EUR",
  });
  expect(unresolved.currency).toBe("EUR");
  expect(unresolved.exchange_rate_source).toBeNull();
  expect(Number(unresolved.exchange_rate)).toBe(1);
  expect(Number(unresolved.base_currency_amount)).toBe(0);

  // A non-ISO currency text from OCR ("DIR") is still saved, as unresolved, text kept as given.
  const dir = await bulkOcr(owner, client, "data:image/png;base64,CgsM", {
    merchant: "Shop",
    subtotal: 30,
    vatAmount: 1.5,
    currency: "DIR",
  });
  expect(dir.currency).toBe("DIR");
  expect(dir.exchange_rate_source).toBeNull();
  expect(Number(dir.exchange_rate)).toBe(1);
  expect(Number(dir.base_currency_amount)).toBe(0);

  // A base-currency receipt keeps rate 1 and its face amount.
  const local = await bulkOcr(owner, client, "data:image/png;base64,BwgJ", {
    merchant: "Shop",
    subtotal: 40,
    vatAmount: 2,
    currency: "AED",
  });
  expect(Number(local.exchange_rate)).toBe(1);
  expect(Number(local.base_currency_amount)).toBeCloseTo(42, 2);
});

it("T-168: the CFO pack month window follows UAE midnight (+4h), not UTC", async () => {
  const owner = await h.createTenant({ name: "T168 CFO Firm", firmRole: "firm_owner" });
  const client = await newClient(owner, "T168 Cfo Client");
  // Amounts 1, 2, 4, 8 identify the receipt in the sum. UAE months: September ends at
  // 2026-09-30T20:00Z and October ends at 2026-10-31T20:00Z.
  const stamps: Array<[number, string]> = [
    [1, "2026-09-30 19:59:59"], // 30 Sep 23:59:59 UAE: September
    [2, "2026-09-30 20:00:00"], // 1 Oct 00:00:00 UAE: October
    [4, "2026-10-31 19:59:59"], // 31 Oct 23:59:59 UAE: October
    [8, "2026-10-31 20:00:00"], // 1 Nov 00:00:00 UAE: November
  ];
  for (const [amount, at] of stamps) {
    await h.sql(
      `INSERT INTO receipts (company_id, amount, vat_amount, currency, posted, uploaded_by, created_at)
       VALUES ($1, $2, 0, 'AED', true, $3, $4::timestamp)`,
      [client, amount, owner.user.id, at]
    );
  }
  const { buildClientCfoPack } = await import("../../server/services/firm-value-ops.service");
  const expensesFor = async (now: string) =>
    (await buildClientCfoPack(client, new Date(now)))!.metrics.expenses;

  expect(await expensesFor("2026-10-15T08:00:00Z")).toBe(1); // September pack
  expect(await expensesFor("2026-11-15T08:00:00Z")).toBe(6); // October pack: 2 + 4
  expect(await expensesFor("2026-12-15T08:00:00Z")).toBe(8); // November pack
  const oct = (await buildClientCfoPack(client, new Date("2026-11-15T08:00:00Z")))!;
  expect(oct.period.start.toISOString()).toBe("2026-09-30T20:00:00.000Z");
  expect(oct.period.end.toISOString()).toBe("2026-10-31T20:00:00.000Z");
});
