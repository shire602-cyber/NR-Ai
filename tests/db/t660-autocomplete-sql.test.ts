/**
 * T-660: GET /api/autocomplete/descriptions aggregates in SQL (ILIKE-style match on the typed
 * text, GROUP BY the normalised description, frequency ranking, LIMIT) instead of loading the
 * whole journal/invoice history per keystroke.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

type T = Awaited<ReturnType<typeof h.createTenant>>;

async function seedMemos(t: T, memos: string[]) {
  let n = 0;
  for (const memo of memos) {
    n++;
    await h.sql(
      `INSERT INTO journal_entries (company_id, created_by, entry_number, date, memo) VALUES ($1, $2, $3, now(), $4)`,
      [t.company.id, t.user.id, `T660-${t.company.id.slice(0, 6)}-${n}`, memo]
    );
  }
}

async function seedInvoiceLines(companyId: string, descriptions: string[]) {
  const [inv] = await h.sql<{ id: string }>(
    `INSERT INTO invoices (company_id, number, customer_name, date, invoice_type, source)
     VALUES ($1, $2, 'Cust', now(), 'invoice', 'app') RETURNING id`,
    [companyId, `T660-INV-${companyId.slice(0, 6)}-${Math.random().toString(36).slice(2, 8)}`]
  );
  for (const d of descriptions) {
    await h.sql(
      `INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price) VALUES ($1, $2, 1, 10)`,
      [inv.id, d]
    );
  }
}

const get = (t: T, params: Record<string, string | number>) => {
  const qs = new URLSearchParams({ companyId: t.company.id, ...params } as Record<string, string>);
  return t.as.get(`/api/autocomplete/descriptions?${qs.toString()}`);
};

it("T-660: ranks by frequency across journal and invoice sources, merging case/space variants", async () => {
  const t = await h.createTenant();
  await seedMemos(t, ["Office rent", "office rent ", "Office rent", "Office supplies"]);
  await seedInvoiceLines(t.company.id, ["OFFICE RENT", "Office consulting", "Office consulting"]);

  const res = await get(t, { query: "office" });
  expect(res.status, res.text).toBe(200);
  expect(res.body).toEqual([
    { text: "Office rent", usageCount: 4 },
    { text: "Office consulting", usageCount: 2 },
    { text: "Office supplies", usageCount: 1 },
  ]);

  // Substring match, case-insensitive.
  const sub = await get(t, { query: "CONSULT" });
  expect(sub.body).toEqual([{ text: "Office consulting", usageCount: 2 }]);

  // The type filter limits the source.
  const journalOnly = await get(t, { query: "office rent", type: "journal" });
  expect(journalOnly.body).toEqual([{ text: "Office rent", usageCount: 3 }]);
  const invoiceOnly = await get(t, { query: "office", type: "invoice" });
  expect(invoiceOnly.body).toEqual([
    { text: "Office consulting", usageCount: 2 },
    { text: "Office rent", usageCount: 1 },
  ]);
});

it("T-660: % and _ in the typed text are literal, not wildcards", async () => {
  const t = await h.createTenant();
  await seedMemos(t, ["50% deposit", "500 deposit", "a_b fee", "axb fee", "back\\slash"]);

  expect((await get(t, { query: "%" })).body).toEqual([{ text: "50% deposit", usageCount: 1 }]);
  expect((await get(t, { query: "_" })).body).toEqual([{ text: "A_b fee", usageCount: 1 }]);
  expect((await get(t, { query: "a_b" })).body).toEqual([{ text: "A_b fee", usageCount: 1 }]);
  expect((await get(t, { query: "\\" })).body).toEqual([{ text: "Back\\slash", usageCount: 1 }]);
});

it("T-660: another company's descriptions never appear", async () => {
  const a = await h.createTenant();
  const b = await h.createTenant();
  await seedMemos(a, ["Shared words alpha"]);
  await seedInvoiceLines(a.company.id, ["Shared words alpha"]);
  await seedMemos(b, ["Shared words beta", "Shared words beta"]);
  await seedInvoiceLines(b.company.id, ["Shared words beta"]);

  const ra = await get(a, { query: "shared" });
  expect(ra.body).toEqual([{ text: "Shared words alpha", usageCount: 2 }]);
  const rb = await get(b, { query: "shared" });
  expect(rb.body).toEqual([{ text: "Shared words beta", usageCount: 3 }]);
});

it("T-660: the limit is respected, defaults to 10, and keeps the highest-frequency rows", async () => {
  const t = await h.createTenant();
  const memos: string[] = [];
  for (let i = 1; i <= 12; i++)
    for (let k = 0; k < i; k++) memos.push(`item ${String(i).padStart(2, "0")}`);
  await seedMemos(t, memos);

  const def = await get(t, { query: "item" });
  expect(def.body).toHaveLength(10);
  expect(def.body[0]).toEqual({ text: "Item 12", usageCount: 12 });
  expect(def.body[9]).toEqual({ text: "Item 03", usageCount: 3 });

  const three = await get(t, { query: "item", limit: 3 });
  expect(three.body.map((r: { text: string }) => r.text)).toEqual([
    "Item 12",
    "Item 11",
    "Item 10",
  ]);
});
