/**
 * T-181 batch 6: invoice document and quote routes that take a row id must answer another
 * tenant's row exactly like a missing one (generic NOT_FOUND "Not found"), even when the body is
 * invalid. Actors: a member of another company and an unassigned NR firm_admin (a bypass actor
 * that the central policy lets through for an existing row, so each route's own guard must run
 * before strictBody). A route-level code or a 400 for the foreign row would be an existence oracle.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { dubaiToday } from "../helpers/dates";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Actor = "member_of_other_company" | "firm_admin";
type Method = "get" | "post" | "put" | "patch" | "delete";

interface Ids {
  invoice: string;
  quote: string;
  /** Owner company (named in the path for company routes). */
  company: string;
  /** The stranger's own company. */
  own: string;
}

interface Call {
  label: string;
  method: Method;
  path: (id: Ids, row: string) => string;
  row: "invoice" | "quote";
  body?: unknown;
}

const BAD = { bogus: 1 };
const inv =
  (suffix = "") =>
  (_: Ids, row: string) =>
    `/api/invoices/${row}${suffix}`;
const quote =
  (suffix = "") =>
  (_: Ids, row: string) =>
    `/api/quotes/${row}${suffix}`;
/** Company routes in the stranger's own company: a foreign invoice id is simply not found. */
const ownCo = (suffix: string) => (ids: Ids, row: string) =>
  `/api/companies/${ids.own}/invoices/${row}${suffix}`;
/** Company routes naming the owner's company, which the stranger cannot reach. */
const foreignCo = (suffix: string) => (ids: Ids, row: string) =>
  `/api/companies/${ids.company}/invoices/${row}${suffix}`;

/** Valid bodies, so the lookup (not the validator) answers; the rest send an empty object. */
const VALID_BODY: Record<string, unknown> = {
  "send-email": { to: "buyer@example.com" },
  "send-reminder": { to: "buyer@example.com" },
  "write-off": { date: "2026-03-01", reason: "Uncollectable" },
  "write-off/reinstate": { date: "2026-03-01", reason: "Collected" },
};

const COMPANY_POSTS = [
  "send-email",
  "send-reminder",
  "payments",
  "write-off",
  "write-off/reinstate",
  "credit-note",
  "debit-note",
] as const;

const CALLS: Call[] = [
  { label: "invoice update", method: "put", path: inv(), row: "invoice", body: BAD },
  { label: "invoice status", method: "patch", path: inv("/status"), row: "invoice", body: BAD },
  { label: "invoice activity", method: "get", path: inv("/activity"), row: "invoice" },
  { label: "invoice attachments list", method: "get", path: inv("/attachments"), row: "invoice" },
  {
    label: "invoice attachment upload",
    method: "post",
    path: inv("/attachments"),
    row: "invoice",
    body: BAD,
  },
  {
    label: "invoice attachment download",
    method: "get",
    path: (_, r) => `/api/invoices/${r}/attachments/${randomUUID()}`,
    row: "invoice",
  },
  {
    label: "invoice attachment delete",
    method: "delete",
    path: (_, r) => `/api/invoices/${r}/attachments/${randomUUID()}`,
    row: "invoice",
  },
  { label: "invoice share", method: "post", path: inv("/share"), row: "invoice", body: BAD },
  { label: "invoice pdf", method: "get", path: inv("/pdf"), row: "invoice" },
  { label: "invoice delivery note", method: "get", path: inv("/delivery-note"), row: "invoice" },
  ...COMPANY_POSTS.flatMap((s): Call[] => [
    { label: `own co ${s}`, method: "post", path: ownCo(`/${s}`), row: "invoice", body: BAD },
    {
      label: `own co ${s} valid`,
      method: "post",
      path: ownCo(`/${s}`),
      row: "invoice",
      body: VALID_BODY[s] ?? {},
    },
    {
      label: `foreign co ${s}`,
      method: "post",
      path: foreignCo(`/${s}`),
      row: "invoice",
      body: BAD,
    },
  ]),
  { label: "own co payments list", method: "get", path: ownCo("/payments"), row: "invoice" },
  { label: "quote get", method: "get", path: quote(), row: "quote" },
  { label: "quote update", method: "put", path: quote(), row: "quote", body: BAD },
  { label: "quote delete", method: "delete", path: quote(), row: "quote" },
  { label: "quote status", method: "patch", path: quote("/status"), row: "quote", body: BAD },
  {
    label: "quote convert",
    method: "post",
    path: quote("/convert-to-invoice"),
    row: "quote",
    body: BAD,
  },
  { label: "quote pdf", method: "get", path: quote("/pdf"), row: "quote" },
  {
    label: "quote send-email",
    method: "post",
    path: quote("/send-email"),
    row: "quote",
    body: BAD,
  },
  {
    label: "document version history",
    method: "get",
    path: (ids, r) => `/api/companies/${ids.own}/document-versions/invoice/${r}`,
    row: "invoice",
  },
  {
    label: "document version create",
    method: "post",
    path: (ids) => `/api/companies/${ids.own}/document-versions`,
    row: "invoice",
    body: BAD,
  },
];

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

describe.each<Actor>(["member_of_other_company", "firm_admin"])(
  "T-181 b6 %s on invoice document and quote by-id routes",
  (kind) => {
    it("answers a foreign row exactly like a missing one", async () => {
      const owner = await h.createTenant({
        planId: "enterprise",
        companyColumns: { company_type: "client" },
      });
      const stranger: Tenant =
        kind === "firm_admin"
          ? await h.createSecondTenant({ firmRole: "firm_admin", planId: "enterprise" })
          : await h.createSecondTenant({ planId: "enterprise" });
      const created = await owner.as.post(`/api/companies/${owner.company.id}/invoices`, {
        customerName: "Acme Gulf FZ-LLC",
        date: dubaiToday(),
        lines: [{ description: "Consulting", quantity: 1, unitPrice: 100, vatRate: 5 }],
      });
      expect(created.status, created.text).toBe(200);
      const q = await owner.as.post(`/api/companies/${owner.company.id}/quotes`, {
        customerName: "Gulf Retail LLC",
        date: "2026-03-01",
        lines: [{ description: "Fit-out", quantity: 1, unitPrice: 5000, vatRate: 0.05 }],
      });
      expect(q.status, q.text).toBe(201);
      const ids: Ids = {
        invoice: created.body.id,
        quote: q.body.id,
        company: owner.company.id,
        own: stranger.company.id,
      };

      const failures: string[] = [];
      for (const c of CALLS) {
        const missing = await stranger.as[c.method](c.path(ids, randomUUID()), c.body);
        const foreign = await stranger.as[c.method](c.path(ids, ids[c.row]), c.body);
        if (/^\/api\/(invoices|quotes)\//.test(c.path(ids, ids[c.row]))) {
          expect(missing.status, c.label).toBe(404);
          expect(missing.body.message, c.label).toBe("Not found");
        }
        const same =
          foreign.status === missing.status &&
          JSON.stringify(stripRequestId(foreign.body)) ===
            JSON.stringify(stripRequestId(missing.body));
        if (!same || foreign.text.includes(ids[c.row])) {
          failures.push(
            `${c.label}: foreign ${foreign.status} ${foreign.text} vs missing ${missing.status} ${missing.text}`
          );
        }
      }
      expect(failures).toEqual([]);
    });
  }
);
