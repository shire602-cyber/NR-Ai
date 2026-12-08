/**
 * T-193: on the scoped-permission route families (companies/:id/team, companies/:id/einvoicing,
 * companies/:id/einvoice, invoices/:id/einvoice) the central company check is skipped for every
 * bypass actor, so each route's own guard must run before strictBody. An invalid body sent to a
 * company (or invoice) the caller cannot reach must answer exactly like one sent to a missing
 * target, never 400 (an existence oracle).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { dubaiToday } from "../helpers/dates";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Method = "post" | "put";
type Actor = "member_of_other_company" | "firm_admin" | "platform_admin";

interface Call {
  label: string;
  method: Method;
  path: (id: string) => string;
  /** company routes take the company id, invoice routes the invoice id. */
  target: "company" | "invoice";
  /** invalid body to send; defaults to BAD. */
  body?: Record<string, unknown>;
}

const BAD = { bogus: 1 };

const company = (suffix: string) => (id: string) => `/api/companies/${id}/${suffix}`;
const invoice = (suffix: string) => (id: string) => `/api/invoices/${id}/${suffix}`;

const CALLS: Call[] = [
  { label: "team invite", method: "post", path: company("team/invite"), target: "company" },
  {
    label: "team member role",
    method: "put",
    path: (i) => `/api/companies/${i}/team/${randomUUID()}`,
    target: "company",
  },
  {
    label: "team firm-access-review",
    method: "post",
    path: company("team/firm-access-review"),
    target: "company",
  },
  {
    label: "einvoicing identity",
    method: "put",
    path: company("einvoicing/identity"),
    target: "company",
  },
  {
    label: "einvoicing settings",
    method: "put",
    path: company("einvoicing/settings"),
    target: "company",
  },
  {
    label: "einvoicing acube reserve",
    method: "post",
    path: company("einvoicing/acube/reserve"),
    target: "company",
  },
  {
    label: "einvoicing partner self-confirm",
    method: "post",
    path: company("einvoicing/partner/self-confirm"),
    target: "company",
  },
  {
    label: "einvoicing lifecycle transition",
    method: "post",
    path: company("einvoicing/lifecycle/transition"),
    target: "company",
  },
  {
    label: "einvoice partner accept-terms",
    method: "post",
    path: company("einvoice/partner/accept-terms"),
    target: "company",
  },
  {
    label: "invoice einvoice confirm-environment",
    method: "post",
    path: invoice("einvoice/confirm-environment"),
    target: "invoice",
  },
  {
    label: "invoice einvoice link",
    method: "post",
    path: invoice("einvoice/link"),
    target: "invoice",
  },
  {
    label: "invoice einvoice release",
    method: "post",
    path: invoice("einvoice/release"),
    target: "invoice",
  },
  {
    label: "invoice einvoice cancel",
    method: "post",
    path: invoice("einvoice/cancel"),
    target: "invoice",
  },
  {
    label: "invoice einvoice buyer",
    method: "put",
    path: invoice("einvoice/buyer"),
    target: "invoice",
  },
  {
    // T-202e: the tenancy guard runs before strictBody (an invalid body must not reveal the row).
    label: "invoice einvoice transaction",
    method: "put",
    path: invoice("einvoice/transaction"),
    target: "invoice",
    body: { beneficiaryId: "x" },
  },
];

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

async function makeStranger(kind: Actor): Promise<Tenant> {
  if (kind === "firm_admin") return h.createSecondTenant({ firmRole: "firm_admin" });
  if (kind === "platform_admin") return h.createSecondTenant({ isAdmin: true });
  return h.createSecondTenant();
}

describe.each<Actor>(["member_of_other_company", "firm_admin", "platform_admin"])(
  "T-193 %s with an invalid body",
  (kind) => {
    it("answers a foreign company or invoice exactly like a missing one", async () => {
      const owner = await h.createTenant();
      const stranger = await makeStranger(kind);
      const created = await owner.as.post(`/api/companies/${owner.company.id}/invoices`, {
        customerName: "Acme Gulf FZ-LLC",
        date: dubaiToday(),
        lines: [{ description: "Consulting", quantity: 1, unitPrice: 100, vatRate: 5 }],
      });
      expect(created.status, created.text).toBe(200);
      const ids = { company: owner.company.id, invoice: created.body.id as string };

      for (const c of CALLS) {
        const missing = await stranger.as[c.method](c.path(randomUUID()), c.body ?? BAD);
        const foreign = await stranger.as[c.method](c.path(ids[c.target]), c.body ?? BAD);
        expect(foreign.text, c.label).not.toContain(ids[c.target]);
        expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(missing.status);
        expect(stripRequestId(foreign.body), c.label).toEqual(stripRequestId(missing.body));
        if (kind !== "platform_admin") {
          // Not reachable: never the validation error that would reveal the target exists.
          expect(foreign.status, `${c.label}: ${foreign.text}`).not.toBe(400);
        }
      }
    });
  }
);
