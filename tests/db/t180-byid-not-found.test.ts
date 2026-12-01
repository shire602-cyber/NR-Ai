/**
 * T-180: the by-id row-existence oracle is closed for bypass actors.
 *
 * Paths whose first segment is in RESOURCES are resolved by row in the central role policy,
 * which answers 404 "Not found" for a missing id. Bypass actors (platform admin, unassigned NR
 * firm_admin) pass the central policy for an existing row in a company they cannot reach, so the
 * in-route helper (findReceiptForUser, quoteForUser, creditNoteForUser, the invoice-template
 * handlers) answers. Each must answer the same body as a missing id, otherwise the actor can
 * tell existing rows from missing ones.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const prevMode = process.env.RBAC_ENFORCE;
afterEach(() => {
  if (prevMode === undefined) delete process.env.RBAC_ENFORCE;
  else process.env.RBAC_ENFORCE = prevMode;
});

type Actor = "firm_admin" | "platform_admin";
type Method = "get" | "post" | "put" | "delete";

interface Rows {
  receipt: string;
  splitReceipt: string;
  quote: string;
  creditNote: string;
  template: string;
}

interface Call {
  label: string;
  method: Method;
  path: (id: string) => string;
  body?: unknown;
  row: keyof Rows;
  /** Statuses the member owner may see for its own row (never the generic 404 body). */
  member: number[];
  /** Run after the other member calls: the call may consume the row. */
  last?: boolean;
}

const CALLS: Call[] = [
  {
    label: "receipt update",
    method: "put",
    path: (id) => `/api/receipts/${id}`,
    body: { merchant: "Renamed Merchant" },
    row: "receipt",
    member: [200],
  },
  {
    label: "receipt delete",
    method: "delete",
    path: (id) => `/api/receipts/${id}`,
    row: "receipt",
    // Posted or inside the retention window answers a 4xx domain error, not a 404.
    member: [200, 204, 409, 422],
  },
  {
    label: "receipt post",
    method: "post",
    path: (id) => `/api/receipts/${id}/post`,
    body: {},
    row: "receipt",
    member: [200, 201, 400, 409, 422],
  },
  {
    label: "receipt revise",
    method: "post",
    path: (id) => `/api/receipts/${id}/revise`,
    body: { reason: "Correct the merchant", merchant: "Revised Merchant" },
    row: "receipt",
    // The seeded receipt is unposted, so its owner gets RECEIPT_NOT_POSTED (409).
    member: [200, 201, 409, 422],
  },
  {
    label: "receipt split",
    method: "post",
    path: (id) => `/api/receipts/${id}/split`,
    body: {
      parts: [
        { merchant: "Part A", amount: 60, vatAmount: 0 },
        { merchant: "Part B", amount: 40, vatAmount: 0 },
      ],
    },
    row: "splitReceipt",
    member: [200, 201, 400, 409, 422],
    last: true,
  },
  {
    label: "quote get",
    method: "get",
    path: (id) => `/api/quotes/${id}`,
    row: "quote",
    member: [200],
  },
  {
    label: "quote delete",
    method: "delete",
    path: (id) => `/api/quotes/${id}`,
    row: "quote",
    member: [200, 204],
  },
  {
    label: "credit note get",
    method: "get",
    path: (id) => `/api/credit-notes/${id}`,
    row: "creditNote",
    member: [200],
  },
  {
    label: "credit note delete",
    method: "delete",
    path: (id) => `/api/credit-notes/${id}`,
    row: "creditNote",
    member: [200, 204],
  },
  {
    label: "invoice template get",
    method: "get",
    path: (id) => `/api/invoice-templates/${id}`,
    row: "template",
    member: [200],
  },
  {
    label: "invoice template update",
    method: "put",
    path: (id) => `/api/invoice-templates/${id}`,
    body: { name: "Renamed template" },
    row: "template",
    member: [200],
  },
  {
    label: "invoice template set-default",
    method: "post",
    path: (id) => `/api/invoice-templates/${id}/set-default`,
    body: {},
    row: "template",
    member: [200, 201],
  },
];

/** Member run order: plain calls, then calls that may consume the row, then deletes. */
const weight = (c: Call) => (c.method === "delete" ? 2 : c.last ? 1 : 0);

const quoteBody = {
  customerName: "Gulf Retail LLC",
  date: "2026-03-01",
  lines: [{ description: "Fit-out", quantity: 1, unitPrice: 5000, vatRate: 0.05 }],
};

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

async function makeStranger(kind: Actor): Promise<Tenant> {
  return kind === "firm_admin"
    ? h.createSecondTenant({ firmRole: "firm_admin", planId: "enterprise" })
    : h.createSecondTenant({ isAdmin: true, planId: "enterprise" });
}

/** One fresh row of each resource in the owner's (NR client) company. */
async function seedRows(owner: Tenant): Promise<Rows> {
  const companyId = owner.company.id;
  const [receipt] = await h.sql<{ id: string }>(
    `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, uploaded_by)
     VALUES ($1, 'Stationery LLC', '2026-01-12', 100, 5, 'AED', $2) RETURNING id`,
    [companyId, owner.user.id]
  );
  const [splitReceipt] = await h.sql<{ id: string }>(
    `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, uploaded_by)
     VALUES ($1, 'Split Source LLC', '2026-01-13', 100, 0, 'AED', $2) RETURNING id`,
    [companyId, owner.user.id]
  );
  const [creditNote] = await h.sql<{ id: string }>(
    `INSERT INTO invoices (company_id, number, customer_name, date, invoice_type, source)
     VALUES ($1, 'CN-T180-1', 'Seed Customer', now(), 'credit_note', 'app') RETURNING id`,
    [companyId]
  );
  const quote = await owner.as.post(`/api/companies/${companyId}/quotes`, quoteBody);
  expect(quote.status, quote.text).toBe(201);
  const template = await owner.as.post(`/api/companies/${companyId}/invoice-templates`, {
    name: "Mine",
  });
  expect(template.status, template.text).toBe(201);
  return {
    receipt: receipt.id,
    splitReceipt: splitReceipt.id,
    quote: quote.body.id,
    creditNote: creditNote.id,
    template: template.body.id,
  };
}

describe.each(["enforce", "report"])("T-180 RBAC_ENFORCE=%s", (mode) => {
  describe.each<Actor>(["firm_admin", "platform_admin"])(
    "%s that cannot reach the company",
    (kind) => {
      it("answers an existing row exactly like a missing id, on every by-id helper", async () => {
        process.env.RBAC_ENFORCE = mode;
        // An NR client company: the unassigned firm_admin is not assigned to it.
        const owner = await h.createTenant({
          planId: "enterprise",
          companyColumns: { company_type: "client" },
        });
        const stranger = await makeStranger(kind);
        const rows = await seedRows(owner);

        for (const c of CALLS) {
          const missing = await stranger.as[c.method](c.path(randomUUID()), c.body);
          expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
          expect(missing.body.message).toBe("Not found");

          const foreignId = rows[c.row];
          const foreign = await stranger.as[c.method](c.path(foreignId), c.body);
          expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
          expect(stripRequestId(foreign.body), c.label).toEqual(stripRequestId(missing.body));
          expect(foreign.text).not.toContain(foreignId);
          expect(foreign.text).not.toContain(owner.company.id);
        }

        // Nothing happened to the rows: the owner still reaches each one.
        for (const [label, path] of [
          ["quote", `/api/quotes/${rows.quote}`],
          ["credit note", `/api/credit-notes/${rows.creditNote}`],
          ["template", `/api/invoice-templates/${rows.template}`],
        ] as const) {
          const own = await owner.as.get(path);
          expect(own.status, `${label} intact: ${own.text}`).toBe(200);
        }
        const receipts = await h.sql<{ id: string }>("SELECT id FROM receipts WHERE id = $1", [
          rows.receipt,
        ]);
        expect(receipts).toHaveLength(1);
      });
    }
  );

  it("a member owner reaches its own rows and gets the generic 404 for a missing id", async () => {
    process.env.RBAC_ENFORCE = mode;
    const owner = await h.createTenant({
      planId: "enterprise",
      companyColumns: { company_type: "client" },
    });
    const rows = await seedRows(owner);

    // Run the non-destructive calls first, deletes last.
    const ordered = [...CALLS].sort((a, b) => weight(a) - weight(b));
    for (const c of ordered) {
      const own = await owner.as[c.method](c.path(rows[c.row]), c.body);
      expect(c.member, `${c.label} owner: ${own.status} ${own.text}`).toContain(own.status);
      expect(own.status, c.label).not.toBe(404);

      const missing = await owner.as[c.method](c.path(randomUUID()), c.body);
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Not found");
    }
  });
});
