/**
 * T-181 batch 1: the by-id row-existence oracle is closed for bypass actors in more helpers.
 *
 * Same contract as t180: paths whose first segment is in RESOURCES are resolved by row in the
 * central role policy, which answers 404 "Not found" for a missing id. Bypass actors (platform
 * admin, unassigned NR firm_admin) pass the central policy for an existing row in a company they
 * cannot reach, so the in-route helper (findInvoiceForUser, requireEntry, templateForUser,
 * endpointForUser, the api-key statements) answers. Each must answer the same body as a missing
 * id, in RBAC_ENFORCE=enforce and in report mode (where the central policy lets a missing id
 * through to the route).
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

const prevMode = process.env.RBAC_ENFORCE;
afterEach(() => {
  if (prevMode === undefined) delete process.env.RBAC_ENFORCE;
  else process.env.RBAC_ENFORCE = prevMode;
});

type Actor = "firm_admin" | "platform_admin";
type Method = "get" | "post" | "put" | "patch" | "delete";

interface Rows {
  invoice: string;
  entry: string;
  recurring: string;
  webhook: string;
  apiKey: string;
}

interface Call {
  label: string;
  method: Method;
  path: (id: string) => string;
  body?: unknown;
  row: keyof Rows;
  /** Statuses the member owner may see for its own row (never the generic 404 body). */
  member: number[];
  /** Run after the other member calls: the call may change or consume the row. */
  last?: boolean;
}

const CALLS: Call[] = [
  // findInvoiceForUser (invoices.routes, invoice-share, invoice-documents)
  {
    label: "invoice get",
    method: "get",
    path: (id) => `/api/invoices/${id}`,
    row: "invoice",
    member: [200],
  },
  {
    label: "invoice update",
    method: "put",
    path: (id) => `/api/invoices/${id}`,
    body: { notes: "Updated note" },
    row: "invoice",
    member: [200],
  },
  {
    label: "invoice delivery note",
    method: "get",
    path: (id) => `/api/invoices/${id}/delivery-note`,
    row: "invoice",
    member: [200, 400, 409, 422],
  },
  {
    label: "invoice share",
    method: "post",
    path: (id) => `/api/invoices/${id}/share`,
    body: {},
    row: "invoice",
    // A draft is never shared (INVOICE_NOT_ISSUED, 409).
    member: [200, 201, 409],
  },
  {
    label: "invoice pdf",
    method: "get",
    path: (id) => `/api/invoices/${id}/pdf`,
    row: "invoice",
    member: [200, 409],
  },
  {
    label: "invoice attachments",
    method: "get",
    path: (id) => `/api/invoices/${id}/attachments`,
    row: "invoice",
    member: [200],
  },
  {
    label: "invoice post",
    method: "post",
    path: (id) => `/api/invoices/${id}/post`,
    body: {},
    row: "invoice",
    member: [200, 201, 400, 409, 422],
    last: true,
  },
  {
    label: "invoice status",
    method: "patch",
    path: (id) => `/api/invoices/${id}/status`,
    body: { status: "sent" },
    row: "invoice",
    member: [200, 400, 409, 422],
    last: true,
  },
  {
    label: "invoice delete",
    method: "delete",
    path: (id) => `/api/invoices/${id}`,
    row: "invoice",
    // An issued invoice is voided, never deleted (4xx domain error, not 404).
    member: [200, 204, 400, 409, 422],
  },
  // requireEntry (journal.routes)
  {
    label: "journal get",
    method: "get",
    path: (id) => `/api/journal/${id}`,
    row: "entry",
    member: [200],
  },
  {
    label: "journal reverse",
    method: "post",
    path: (id) => `/api/journal/${id}/reverse`,
    body: { reason: "Entered twice" },
    row: "entry",
    member: [200, 201],
    last: true,
  },
  {
    label: "journal delete",
    method: "delete",
    path: (id) => `/api/journal/${id}`,
    row: "entry",
    // A posted entry is reversed, never deleted.
    member: [200, 204, 400, 409, 422],
  },
  // templateForUser (recurring-invoices.routes)
  {
    label: "recurring invoice update",
    method: "patch",
    path: (id) => `/api/recurring-invoices/${id}`,
    body: { customerName: "Renamed Customer" },
    row: "recurring",
    member: [200],
  },
  {
    label: "recurring invoice toggle",
    method: "patch",
    path: (id) => `/api/recurring-invoices/${id}/toggle`,
    body: {},
    row: "recurring",
    member: [200],
  },
  {
    label: "recurring invoice delete",
    method: "delete",
    path: (id) => `/api/recurring-invoices/${id}`,
    row: "recurring",
    member: [200, 204],
  },
  // endpointForUser (webhooks.routes)
  {
    label: "webhook update",
    method: "put",
    path: (id) => `/api/webhooks/${id}`,
    body: { isActive: true },
    row: "webhook",
    member: [200],
  },
  {
    label: "webhook delete",
    method: "delete",
    path: (id) => `/api/webhooks/${id}`,
    row: "webhook",
    member: [200, 204],
  },
  // api-keys.routes UPDATE ... RETURNING statements
  {
    label: "api key update",
    method: "put",
    path: (id) => `/api/api-keys/${id}`,
    body: { name: "Renamed key" },
    row: "apiKey",
    member: [200],
  },
  {
    label: "api key revoke",
    method: "delete",
    path: (id) => `/api/api-keys/${id}`,
    row: "apiKey",
    member: [200, 204],
  },
];

/** Member run order: plain calls, then calls that may change the row, then deletes. */
const weight = (c: Call) => (c.method === "delete" ? 2 : c.last ? 1 : 0);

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
  const invoice = await owner.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "Gulf Retail LLC",
    date: "2026-03-01",
    lines: [{ description: "Fit-out", quantity: 1, unitPrice: 5000, vatRate: 5 }],
  });
  expect(invoice.status, invoice.text).toBe(200);
  const cash = await accountByCode(owner, "1010");
  const expense = await accountByCode(owner, "5120");
  const entry = await postJournalEntry(owner, {
    date: "2026-03-02",
    lines: [
      { accountId: expense.id, debit: 100 },
      { accountId: cash.id, credit: 100 },
    ],
  });
  const recurring = await owner.as.post(`/api/companies/${companyId}/recurring-invoices`, {
    customerName: "Retainer Co",
    startDate: "2026-06-01",
    frequency: "monthly",
    autoIssue: false,
    autoSend: false,
    lines: [{ description: "Retainer", quantity: 1, unitPrice: 500, vatRate: 5 }],
  });
  expect(recurring.status, recurring.text).toBe(200);
  const webhook = await owner.as.post(`/api/companies/${companyId}/webhooks`, {
    url: "https://93.184.215.14/muhasib",
    events: ["invoice.issued"],
  });
  expect(webhook.status, webhook.text).toBe(201);
  const apiKey = await owner.as.post(`/api/companies/${companyId}/api-keys`, {
    name: "Integration",
    scopes: ["read:invoices"],
  });
  expect(apiKey.status, apiKey.text).toBe(201);
  return {
    invoice: invoice.body.id,
    entry: entry.id,
    recurring: recurring.body.id,
    webhook: webhook.body.id,
    apiKey: apiKey.body.id,
  };
}

describe.each(["enforce", "report"])("T-181 RBAC_ENFORCE=%s", (mode) => {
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
        const own = await owner.as.get(`/api/invoices/${rows.invoice}`);
        expect(own.status, own.text).toBe(200);
        expect(own.body.status).toBe("draft");
        const entry = await owner.as.get(`/api/journal/${rows.entry}`);
        expect(entry.status, entry.text).toBe(200);
        const keys = await h.sql<{ id: string }>(
          "SELECT id FROM api_keys WHERE id = $1 AND revoked_at IS NULL AND name = 'Integration'",
          [rows.apiKey]
        );
        expect(keys).toHaveLength(1);
        const hooks = await h.sql<{ id: string }>(
          "SELECT id FROM webhook_endpoints WHERE id = $1",
          [rows.webhook]
        );
        expect(hooks).toHaveLength(1);
        const recurring = await h.sql<{ id: string }>(
          "SELECT id FROM recurring_invoices WHERE id = $1",
          [rows.recurring]
        );
        expect(recurring).toHaveLength(1);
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
