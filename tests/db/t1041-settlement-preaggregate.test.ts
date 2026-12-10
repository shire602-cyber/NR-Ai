/**
 * T-1041: aged receivables pre-aggregate settlements once per company instead of running
 * correlated subqueries per invoice (aged payables measured no gain and are unchanged).
 * The figures must not move: this file copies the settlement SQL
 * of the code BEFORE the change (as expanded text, not the refactored builders) and requires the new
 * queries to return the same rows, in the same order, on generated books that hold every edge the
 * rule knows: partial and full payments, payment reversals, voids, credit-note invoices, legacy
 * credit notes (with and without a consolidated invoice), customer credit applications and refunds,
 * foreign currency, a zero booking rate, null bill totals and statuses, payments dated after the
 * report date, an as-of date before a payment and settlements on either side of the UAE midnight.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

// ---- The base's SQL, copied verbatim (placeholders: $1 company, $2 as-of date) --------------------

const BASE_RECEIVABLES_SQL = `SELECT i.id, i.number, COALESCE(NULLIF(TRIM(i.customer_name), ''), 'Unknown Customer') AS name,
              ((i.date + interval '4 hours')::date)::text AS date,
              COALESCE(((i.due_date + interval '4 hours')::date), ((i.date + interval '4 hours')::date) + 30)::text AS due,
              COALESCE(i.currency, co.base_currency) AS currency,
              ($2::date - COALESCE(((i.due_date + interval '4 hours')::date), ((i.date + interval '4 hours')::date) + 30)) AS days,
              ROUND(((CASE WHEN COALESCE(i.invoice_type, 'invoice') = 'credit_note' THEN 0
               ELSE GREATEST(i.total - (COALESCE((SELECT SUM(sp.amount) FROM invoice_payments sp
                      WHERE sp.invoice_id = i.id AND sp.company_id = i.company_id AND ((sp.date + interval '4 hours')::date) <= $2::date), 0) + (COALESCE((SELECT SUM(-scn.total) FROM invoices scn
                           WHERE scn.original_invoice_id = i.id
                             AND scn.company_id = i.company_id
                             AND scn.invoice_type = 'credit_note'
                             AND scn.status NOT IN ('draft', 'void', 'cancelled') AND ((scn.date + interval '4 hours')::date) <= $2::date), 0)
              + COALESCE((SELECT SUM(ABS(slc.total)) FROM credit_notes slc
                           WHERE slc.invoice_id = i.id AND slc.status = 'issued'
                             AND slc.company_id = i.company_id
                             AND slc.journal_entry_id IS NOT NULL
                             AND NOT EXISTS (SELECT 1 FROM invoices sm
                                              WHERE sm.legacy_credit_note_id = slc.id
                                                AND sm.company_id = slc.company_id) AND ((slc.date + interval '4 hours')::date) <= $2::date), 0)) + COALESCE((SELECT SUM(sa.amount) FROM customer_credit_allocations sa
                         WHERE sa.invoice_id = i.id AND sa.company_id = i.company_id
                           AND sa.kind = 'apply' AND ((sa.date + interval '4 hours')::date) <= $2::date), 0)), 0) END)) * COALESCE(NULLIF(i.exchange_rate, 0), 1) * 100)::bigint AS open_fils
         FROM invoices i
         JOIN companies co ON co.id = i.company_id
        WHERE i.company_id = $1
          AND i.status NOT IN ('draft', 'void', 'cancelled')
          AND COALESCE(i.invoice_type, 'invoice') <> 'credit_note'
          AND ((i.date + interval '4 hours')::date) <= $2::date
        ORDER BY i.date, i.number`;

// ---- Generated books --------------------------------------------------------------------------------

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SCALE = Number(process.env.T1041_SCALE || 1);
const AS_OFS = ["2024-12-31", "2025-06-15", "2025-09-30", "2026-03-15", "2026-12-10"];
const day = 86_400_000;
const T0 = Date.UTC(2025, 0, 1);
const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "");
const money = (n: number) => Math.round(n * 100) / 100;

interface Books {
  invoices: Record<string, unknown>[];
  payments: Record<string, unknown>[];
  creditNotes: Record<string, unknown>[];
  allocations: Record<string, unknown>[];
  bills: Record<string, unknown>[];
  billPayments: Record<string, unknown>[];
  consolidate: { invoiceId: string; creditNoteId: string }[];
}

function generate(companyId: string, nInvoices: number, nBills: number, seed: number): Books {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  // Include the UAE-midnight edge: 19:59:59.999999 and 20:00:00 UTC.
  const clock = () =>
    pick([0, 3600_000 * 9, 3600_000 * 15, 72_000_000 - 1, 72_000_000, 86_399_000]);
  const b: Books = {
    invoices: [],
    payments: [],
    creditNotes: [],
    allocations: [],
    bills: [],
    billPayments: [],
    consolidate: [],
  };
  const edgeDay = Date.UTC(2025, 5, 15);
  for (let n = 0; n < nInvoices; n++) {
    const id = randomUUID();
    const date = T0 + Math.floor(r() * 540) * day + clock();
    const cur = pick(["AED", "AED", "AED", "USD", "EUR"]);
    const rate = cur === "AED" ? pick([1, 1, 0]) : cur === "USD" ? 3.6725 : 4.0;
    const total = money(10 + r() * 5000);
    const roll = r();
    const status =
      roll < 0.5
        ? "paid"
        : roll < 0.7
          ? "partial"
          : roll < 0.88
            ? "sent"
            : roll < 0.92
              ? "draft"
              : roll < 0.96
                ? "void"
                : "cancelled";
    const type = r() < 0.04 ? "credit_note" : "invoice";
    b.invoices.push({
      id,
      company_id: companyId,
      number: `INV-${seed}-${String(n).padStart(6, "0")}`,
      customer_name: r() < 0.02 ? "  " : `Customer ${Math.floor(r() * 300)}`,
      date: iso(date),
      due_date: r() < 0.15 ? null : iso(date + Math.floor(r() * 60) * day),
      status,
      total: type === "credit_note" ? -money(total / 4) : total,
      currency: cur,
      exchange_rate: rate,
      invoice_type: type,
      original_invoice_id: null,
    });
    if (type === "credit_note") continue;
    const nPay =
      status === "paid"
        ? 1 + Math.floor(r() * 2)
        : status === "partial"
          ? 1 + Math.floor(r() * 3)
          : 0;
    for (let k = 0; k < nPay; k++) {
      const share = status === "paid" ? (k === nPay - 1 ? 1.05 : 0.5) : 0.15 + r() * 0.2;
      const when =
        r() < 0.05
          ? edgeDay + pick([72_000_000 - 1, 72_000_000])
          : date + Math.floor(r() * 400) * day + clock();
      const pid = randomUUID();
      b.payments.push({
        id: pid,
        invoice_id: id,
        company_id: companyId,
        amount: money(total * share),
        date: iso(when),
        method: "bank",
        reference: null,
      });
      if (r() < 0.07) {
        // A voided receipt: the negative reversal row dated later, referencing the payment id.
        b.payments.push({
          id: randomUUID(),
          invoice_id: id,
          company_id: companyId,
          amount: -money(total * share),
          date: iso(when + Math.floor(r() * 30) * day),
          method: "payment_reversal",
          reference: pid,
        });
      }
    }
    if (r() < 0.06) {
      // A credit-note invoice issued against it (counted by credited), sometimes void/draft.
      b.invoices.push({
        id: randomUUID(),
        company_id: companyId,
        number: `CN-${seed}-${n}`,
        customer_name: "CN",
        date: iso(date + Math.floor(r() * 200) * day + clock()),
        due_date: null,
        status: pick(["sent", "sent", "paid", "void", "draft"]),
        total: -money(total * (0.1 + r() * 0.5)),
        currency: cur,
        exchange_rate: rate,
        invoice_type: "credit_note",
        original_invoice_id: id,
      });
    }
    if (r() < 0.05) {
      const cnId = randomUUID();
      b.creditNotes.push({
        id: cnId,
        company_id: companyId,
        invoice_id: id,
        number: `LCN-${seed}-${n}`,
        customer_name: "Legacy",
        date: iso(date + Math.floor(r() * 200) * day + clock()),
        currency: cur,
        total: pick([1, -1]) * money(total * 0.2),
        status: pick(["issued", "issued", "issued", "draft"]),
        with_journal: r() < 0.85,
      });
      if (r() < 0.3) b.consolidate.push({ invoiceId: id, creditNoteId: cnId });
    }
    if (r() < 0.05) {
      b.allocations.push({
        id: randomUUID(),
        company_id: companyId,
        invoice_id: r() < 0.9 ? id : null,
        kind: pick(["apply", "apply", "refund"]),
        amount: money(total * 0.25),
        date: iso(date + Math.floor(r() * 300) * day + clock()),
      });
    }
  }
  for (let n = 0; n < nBills; n++) {
    const id = randomUUID();
    const date = T0 + Math.floor(r() * 540) * day + clock();
    const cur = pick(["AED", "AED", "USD", "EUR"]);
    const total = r() < 0.03 ? null : money(10 + r() * 4000);
    const roll = r();
    const status =
      roll < 0.45
        ? "paid"
        : roll < 0.65
          ? "partial"
          : roll < 0.85
            ? "approved"
            : roll < 0.88
              ? null
              : pick(["pending", "void", "draft", "rejected"]);
    b.bills.push({
      id,
      company_id: companyId,
      vendor_name: r() < 0.03 ? "" : `Vendor ${Math.floor(r() * 120)}`,
      bill_number: r() < 0.05 ? null : `B-${seed}-${String(n).padStart(6, "0")}`,
      bill_date: iso(date),
      due_date: r() < 0.2 ? null : iso(date + Math.floor(r() * 60) * day),
      currency: r() < 0.1 ? null : cur,
      total_amount: total,
      exchange_rate: cur === "USD" ? 3.6725 : cur === "EUR" ? 4 : pick([1, 1, 0]),
      status,
    });
    const t = total ?? 0;
    const nPay =
      status === "paid"
        ? 1 + Math.floor(r() * 2)
        : status === "partial"
          ? 1 + Math.floor(r() * 3)
          : r() < 0.05
            ? 1
            : 0;
    for (let k = 0; k < nPay; k++) {
      const amount = money(
        t * (status === "paid" ? (k === nPay - 1 ? 0.6 : 0.5) : 0.1 + r() * 0.25)
      );
      const when = date + Math.floor(r() * 400) * day + clock();
      b.billPayments.push({
        id: randomUUID(),
        bill_id: id,
        payment_date: iso(when),
        amount,
        kind: pick(["payment", "payment", "prepayment", "vendor_credit"]),
      });
      if (r() < 0.07) {
        b.billPayments.push({
          id: randomUUID(),
          bill_id: id,
          payment_date: iso(when + Math.floor(r() * 30) * day),
          amount: -amount,
          kind: "reversal",
        });
      }
    }
  }
  return b;
}

async function seed(t: Tenant, nInvoices: number, nBills: number, seedNo: number) {
  const cid = t.company.id;
  const books = generate(cid, nInvoices, nBills, seedNo);
  const [account] = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 LIMIT 1`,
    [cid]
  );
  const [je] = await h.sql<{ id: string }>(
    `INSERT INTO journal_entries (company_id, entry_number, date, status, created_by) VALUES ($1, $2, now(), 'posted', $3) RETURNING id`,
    [cid, `JE-T1041-${seedNo}`, t.user.id]
  );
  const [credit] = await h.sql<{ id: string }>(
    `INSERT INTO customer_credits (company_id, customer_name, source_type, source_id, liability_account_id, amount, remaining)
     VALUES ($1, 'Customer 1', 'overpayment', $2, $3, 1000, 1000) RETURNING id`,
    [cid, randomUUID(), account.id]
  );
  const chunk = async (
    rows: Record<string, unknown>[],
    run: (part: string) => Promise<unknown>
  ) => {
    for (let i = 0; i < rows.length; i += 2000) await run(JSON.stringify(rows.slice(i, i + 2000)));
  };
  // Credit-note invoices reference originals, so insert originals first, then the rest.
  const orig = books.invoices.filter((x) => x.original_invoice_id === null);
  const cns = books.invoices.filter((x) => x.original_invoice_id !== null);
  const insInv = (part: string) =>
    h.sql(
      `INSERT INTO invoices (id, company_id, number, customer_name, date, due_date, status, total, currency, exchange_rate, invoice_type, original_invoice_id)
       SELECT x.id, x.company_id, x.number, x.customer_name, x.date, x.due_date, x.status, x.total, x.currency, x.exchange_rate, x.invoice_type, x.original_invoice_id
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, company_id uuid, number text, customer_name text, date timestamp, due_date timestamp, status text, total numeric, currency text, exchange_rate numeric, invoice_type text, original_invoice_id uuid)`,
      [part]
    );
  await chunk(orig, insInv);
  await chunk(cns, insInv);
  await chunk(books.payments, (part) =>
    h.sql(
      `INSERT INTO invoice_payments (id, invoice_id, company_id, amount, date, method, reference, created_by)
       SELECT x.id, x.invoice_id, x.company_id, x.amount, x.date, x.method, x.reference, '${t.user.id}'
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, invoice_id uuid, company_id uuid, amount numeric, date timestamp, method text, reference text)`,
      [part]
    )
  );
  await chunk(books.creditNotes, (part) =>
    h.sql(
      `INSERT INTO credit_notes (id, company_id, invoice_id, number, customer_name, date, currency, total, status, journal_entry_id)
       SELECT x.id, x.company_id, x.invoice_id, x.number, x.customer_name, x.date, x.currency, x.total, x.status,
              CASE WHEN x.with_journal THEN '${je.id}'::uuid END
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, company_id uuid, invoice_id uuid, number text, customer_name text, date timestamp, currency text, total numeric, status text, with_journal boolean)`,
      [part]
    )
  );
  // A consolidated legacy note is represented by a credit-note invoice that points back at it.
  for (const c of books.consolidate.slice(0, 200)) {
    await h.sql(
      `INSERT INTO invoices (company_id, number, customer_name, date, status, total, invoice_type, original_invoice_id, legacy_credit_note_id, exchange_rate)
       SELECT company_id, 'MIG-' || number, customer_name, date, 'sent', -ABS(total), 'credit_note', $2, id, 1
         FROM credit_notes WHERE id = $1`,
      [c.creditNoteId, c.invoiceId]
    );
  }
  await chunk(books.allocations, (part) =>
    h.sql(
      `INSERT INTO customer_credit_allocations (id, company_id, credit_id, kind, invoice_id, amount, date)
       SELECT x.id, x.company_id, '${credit.id}', x.kind, x.invoice_id, x.amount, x.date
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, company_id uuid, invoice_id uuid, kind text, amount numeric, date timestamp)`,
      [part]
    )
  );
  await chunk(books.bills, (part) =>
    h.sql(
      `INSERT INTO vendor_bills (id, company_id, vendor_name, bill_number, bill_date, due_date, currency, total_amount, exchange_rate, status)
       SELECT x.id, x.company_id, x.vendor_name, x.bill_number, x.bill_date, x.due_date, x.currency, x.total_amount, x.exchange_rate, x.status
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, company_id uuid, vendor_name text, bill_number text, bill_date timestamp, due_date timestamp, currency text, total_amount numeric, exchange_rate numeric, status text)`,
      [part]
    )
  );
  await chunk(books.billPayments, (part) =>
    h.sql(
      `INSERT INTO bill_payments (id, bill_id, payment_date, amount, kind)
       SELECT x.id, x.bill_id, x.payment_date, x.amount, x.kind
         FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, bill_id uuid, payment_date timestamp, amount numeric, kind text)`,
      [part]
    )
  );
  return books;
}

async function timed<T>(fn: () => Promise<T>, runs = 3): Promise<{ ms: number; out: T }> {
  let best = Infinity;
  let out!: T;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    out = await fn();
    best = Math.min(best, performance.now() - t0);
  }
  return { ms: Math.round(best), out };
}

describe("T-1041 settlement pre-aggregation", () => {
  it("returns exactly the base rows on generated books (several companies, every edge)", async () => {
    const a = await h.createTenant();
    const b = await h.createSecondTenant();
    const c = await h.createTenant({ name: "TenantC" });
    const sizes: [Tenant, number, number, number][] = [
      [a, Math.round(3500 * SCALE), Math.round(1500 * SCALE), 11],
      [b, Math.round(400 * SCALE), Math.round(200 * SCALE), 22],
      [c, Math.round(300 * SCALE), Math.round(100 * SCALE), 33],
    ];
    for (const [t, ni, nb, sd] of sizes) await seed(t, ni, nb, sd);
    await h.sql("ANALYZE");

    const aging = await import("../../server/reporting/aging");
    const bench: string[] = [];
    let compared = 0;
    for (const [t] of sizes) {
      for (const asOf of AS_OFS) {
        const cid = t.company.id;
        const baseRec = await timed(() => h.sql(BASE_RECEIVABLES_SQL, [cid, asOf]));
        const newRec = await timed(() => h.sql(aging.AGED_RECEIVABLES_SQL, [cid, asOf]));
        // Open documents: every figure and the order must match; zero-balance rows are dropped in SQL.
        const open = baseRec.out.filter((r: any) => Number(r.open_fils) > 0);
        expect(newRec.out).toEqual(open);
        compared += open.length;

        // The finished reports use only these rows, so their totals follow.
        const rep = await aging.agedReceivables({ companyId: cid, asOf: asOf as any });
        expect(Math.round(rep.totals.total * 100)).toBe(
          open.reduce((n: number, r: any) => n + Number(r.open_fils), 0)
        );
        bench.push(
          `${t.company.name} ${asOf} receivables base=${baseRec.ms}ms new=${newRec.ms}ms rows=${open.length}/${baseRec.out.length}`
        );
      }
    }
    expect(compared).toBeGreaterThan(5000);
    if (process.env.T1041_BENCH_OUT)
      fs.writeFileSync(process.env.T1041_BENCH_OUT, bench.join(String.fromCharCode(10)));
  });
});
