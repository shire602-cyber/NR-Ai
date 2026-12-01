/**
 * T-181 batch 4: by-id existence oracle in the money-document routes (bill-pay, receipts,
 * expense-claims, purchase-orders, fixed-assets).
 *
 * Another tenant's row and a missing row must answer identically (status and body minus
 * requestId): the generic NOT_FOUND "Not found". Write routes get an invalid body ({bogus:1}),
 * so a strictBody that ran before the reach check would show up as 400 for the foreign row.
 * Actors: a member of another company, and an unassigned NR firm_admin (bypass actor).
 * Company-scoped receipt routes are also checked with the stranger's own company id, where the
 * foreign receipt id must read as missing.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

type Actor = "member_of_other_company" | "firm_admin";
type Method = "get" | "post" | "put" | "patch" | "delete";

interface Seeded {
  id: string;
  extra?: string;
}

interface Call {
  label: string;
  method: Method;
  path: (id: string, extra: string | undefined, company: string) => string;
  /** Which company the path names: the owner's (foreign) or the stranger's own. */
  company?: "owner" | "stranger";
  body?: unknown;
  seed: (owner: Tenant) => Promise<Seeded>;
}

const BOGUS = { bogus: 1 };

async function receiptIn(owner: Tenant): Promise<Seeded> {
  const r = await owner.as.post(`/api/companies/${owner.company.id}/receipts`, {
    date: "2026-01-15",
    merchant: "Fixture",
    amount: 100,
    vatAmount: 5,
  });
  expect(r.status, r.text).toBe(200);
  return { id: r.body.id };
}

async function billIn(owner: Tenant): Promise<Seeded> {
  const b = await owner.as.post(`/api/companies/${owner.company.id}/bills`, {
    vendor_name: "Acme Hosting LLC",
    vendor_trn: "100000000000003",
    bill_number: `B-${randomUUID().slice(0, 8)}`,
    bill_date: "2026-03-15",
    due_date: "2026-04-14",
    save_as_draft: true,
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  return { id: b.body.id };
}

async function claimIn(owner: Tenant): Promise<Seeded> {
  const c = await owner.as.post(`/api/companies/${owner.company.id}/expense-claims`, {
    title: "March travel",
    items: [
      {
        expense_date: "2026-03-10",
        category: "Travel",
        description: "Taxi",
        amount: 100,
        vat_amount: 5,
        has_tax_invoice: true,
      },
    ],
  });
  expect(c.status, c.text).toBe(200);
  return { id: c.body.id, extra: c.body.items[0].id };
}

async function poIn(owner: Tenant): Promise<Seeded> {
  const p = await owner.as.post(`/api/companies/${owner.company.id}/purchase-orders`, {
    vendorName: "Acme",
    date: "2026-01-15",
    lines: [{ description: "x", quantity: 3, unitPrice: 10, vatRate: 5 }],
  });
  expect(p.status, p.text).toBe(201);
  return { id: p.body.id };
}

async function assetIn(owner: Tenant): Promise<Seeded> {
  const bank = await accountByCode(owner, "1020");
  const a = await owner.as.post(`/api/companies/${owner.company.id}/fixed-assets`, {
    assetName: "Laptop",
    category: "Computer Equipment",
    purchaseDate: "2026-01-15",
    purchaseCost: 12000,
    usefulLifeYears: 5,
    paymentAccountId: bank.id,
  });
  expect(a.status, a.text).toBe(201);
  return { id: a.body.id };
}

const by =
  (prefix: string, suffix = "") =>
  (id: string) =>
    `${prefix}/${id}${suffix}`;

const CALLS: Call[] = [
  // receipts
  { label: "receipt put", method: "put", path: by("/api/receipts"), body: BOGUS, seed: receiptIn },
  {
    label: "receipt revise",
    method: "post",
    path: by("/api/receipts", "/revise"),
    body: BOGUS,
    seed: receiptIn,
  },
  {
    label: "receipt split",
    method: "post",
    path: by("/api/receipts", "/split"),
    body: BOGUS,
    seed: receiptIn,
  },
  {
    label: "receipt post",
    method: "post",
    path: by("/api/receipts", "/post"),
    body: BOGUS,
    seed: receiptIn,
  },
  { label: "receipt delete", method: "delete", path: by("/api/receipts"), seed: receiptIn },
  {
    label: "receipt review-decision (foreign company)",
    method: "post",
    path: (id, _x, co) => `/api/companies/${co}/receipts/${id}/review-decision`,
    body: BOGUS,
    seed: receiptIn,
  },
  {
    label: "receipt review-decision (own company)",
    method: "post",
    company: "stranger",
    path: (id, _x, co) => `/api/companies/${co}/receipts/${id}/review-decision`,
    // Valid body: inside the caller's own company the row lookup is the only thing that differs.
    body: { decision: "accepted", band: "high" },
    seed: receiptIn,
  },
  {
    label: "receipt image (foreign company)",
    method: "get",
    path: (id, _x, co) => `/api/companies/${co}/receipts/${id}/image`,
    seed: receiptIn,
  },
  {
    label: "receipt image (own company)",
    method: "get",
    company: "stranger",
    path: (id, _x, co) => `/api/companies/${co}/receipts/${id}/image`,
    seed: receiptIn,
  },
  {
    label: "receipt pdf (foreign company)",
    method: "get",
    path: (id, _x, co) => `/api/companies/${co}/receipts/${id}/pdf`,
    seed: receiptIn,
  },
  {
    label: "receipt pdf (own company)",
    method: "get",
    company: "stranger",
    path: (id, _x, co) => `/api/companies/${co}/receipts/${id}/pdf`,
    seed: receiptIn,
  },
  // bills
  {
    label: "bill payment",
    method: "post",
    path: by("/api/bills", "/payments"),
    body: BOGUS,
    seed: billIn,
  },
  {
    label: "bill payment void",
    method: "post",
    path: (id, x) => `/api/bills/${id}/payments/${x ?? randomUUID()}/void`,
    body: BOGUS,
    seed: async (o) => ({ ...(await billIn(o)), extra: randomUUID() }),
  },
  {
    label: "bill attachment",
    method: "post",
    path: by("/api/bills", "/attachment"),
    body: BOGUS,
    seed: billIn,
  },
  {
    label: "bill attachment get",
    method: "get",
    path: by("/api/bills", "/attachment"),
    seed: billIn,
  },
  {
    label: "bill reject",
    method: "post",
    path: by("/api/bills", "/reject"),
    body: BOGUS,
    seed: billIn,
  },
  // expense claims
  {
    label: "claim patch",
    method: "patch",
    path: by("/api/expense-claims"),
    body: BOGUS,
    seed: claimIn,
  },
  {
    label: "claim submit",
    method: "post",
    path: by("/api/expense-claims", "/submit"),
    body: BOGUS,
    seed: claimIn,
  },
  {
    label: "claim approve",
    method: "post",
    path: by("/api/expense-claims", "/approve"),
    body: BOGUS,
    seed: claimIn,
  },
  {
    label: "claim reject",
    method: "post",
    path: by("/api/expense-claims", "/reject"),
    body: BOGUS,
    seed: claimIn,
  },
  {
    label: "claim mark-paid",
    method: "post",
    path: by("/api/expense-claims", "/mark-paid"),
    body: BOGUS,
    seed: claimIn,
  },
  {
    label: "claim payroll-reimbursement",
    method: "post",
    path: by("/api/expense-claims", "/payroll-reimbursement"),
    body: BOGUS,
    seed: claimIn,
  },
  {
    label: "claim item receipt",
    method: "get",
    path: (id, x) => `/api/expense-claims/${id}/items/${x ?? randomUUID()}/receipt`,
    seed: claimIn,
  },
  // purchase orders
  { label: "po get", method: "get", path: by("/api/purchase-orders"), seed: poIn },
  { label: "po match", method: "get", path: by("/api/purchase-orders", "/match"), seed: poIn },
  { label: "po put", method: "put", path: by("/api/purchase-orders"), body: BOGUS, seed: poIn },
  { label: "po delete", method: "delete", path: by("/api/purchase-orders"), seed: poIn },
  {
    label: "po send",
    method: "post",
    path: by("/api/purchase-orders", "/send"),
    body: BOGUS,
    seed: poIn,
  },
  {
    label: "po approve",
    method: "post",
    path: by("/api/purchase-orders", "/approve"),
    body: BOGUS,
    seed: poIn,
  },
  {
    label: "po cancel",
    method: "post",
    path: by("/api/purchase-orders", "/cancel"),
    body: BOGUS,
    seed: poIn,
  },
  {
    label: "po receive",
    method: "post",
    path: by("/api/purchase-orders", "/receive"),
    body: BOGUS,
    seed: poIn,
  },
  {
    label: "po convert-to-bill",
    method: "post",
    path: by("/api/purchase-orders", "/convert-to-bill"),
    body: BOGUS,
    seed: poIn,
  },
  { label: "po pdf", method: "get", path: by("/api/purchase-orders", "/pdf"), seed: poIn },
  // fixed assets
  { label: "asset get", method: "get", path: by("/api/fixed-assets"), seed: assetIn },
  { label: "asset events", method: "get", path: by("/api/fixed-assets", "/events"), seed: assetIn },
  {
    label: "asset schedule",
    method: "get",
    path: by("/api/fixed-assets", "/schedule"),
    seed: assetIn,
  },
  {
    label: "asset patch",
    method: "patch",
    path: by("/api/fixed-assets"),
    body: BOGUS,
    seed: assetIn,
  },
  { label: "asset delete", method: "delete", path: by("/api/fixed-assets"), seed: assetIn },
  {
    label: "asset capitalize",
    method: "post",
    path: by("/api/fixed-assets", "/capitalize"),
    body: BOGUS,
    seed: assetIn,
  },
  {
    label: "asset depreciate",
    method: "post",
    path: by("/api/fixed-assets", "/depreciate"),
    body: BOGUS,
    seed: assetIn,
  },
  {
    label: "asset revalue",
    method: "post",
    path: by("/api/fixed-assets", "/revalue"),
    body: BOGUS,
    seed: assetIn,
  },
  {
    label: "asset impair",
    method: "post",
    path: by("/api/fixed-assets", "/impair"),
    body: BOGUS,
    seed: assetIn,
  },
  {
    label: "asset dispose",
    method: "post",
    path: by("/api/fixed-assets", "/dispose"),
    body: BOGUS,
    seed: assetIn,
  },
];

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

describe.each<Actor>(["member_of_other_company", "firm_admin"])(
  "T-181 batch 4 %s on money-document by-id routes",
  (kind) => {
    it("answers a foreign row exactly like a missing id", async () => {
      const owner = await h.createTenant({
        planId: "enterprise",
        companyColumns: { company_type: "client" },
      });
      const stranger: Tenant =
        kind === "firm_admin"
          ? await h.createSecondTenant({ firmRole: "firm_admin", planId: "enterprise" })
          : await h.createSecondTenant({ planId: "enterprise" });

      const failures: string[] = [];
      for (const c of CALLS) {
        const row = await c.seed(owner);
        const company = c.company === "stranger" ? stranger.company.id : owner.company.id;
        // Missing-company control uses the same company the path names.
        const missing = await stranger.as[c.method](
          c.path(randomUUID(), randomUUID(), company),
          c.body
        );
        const foreign = await stranger.as[c.method](c.path(row.id, row.extra, company), c.body);
        const same =
          missing.status === 404 &&
          (c.company === "stranger" || missing.body.code === "NOT_FOUND") &&
          foreign.status === missing.status &&
          JSON.stringify(stripRequestId(foreign.body)) ===
            JSON.stringify(stripRequestId(missing.body)) &&
          !foreign.text.includes(row.id);
        if (!same) {
          failures.push(
            `${c.label}: missing ${missing.status} ${missing.text} | foreign ${foreign.status} ${foreign.text}`
          );
        }
      }
      expect(failures, failures.join("\n")).toEqual([]);
    });
  }
);
