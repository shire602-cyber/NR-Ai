/**
 * T-179 batch 3: the in-route company guards of vat, vat-autopilot, corporate-tax,
 * compliance-calendar, compliance-dashboard, month-end and evidence-center answered 403
 * "Access denied" for a company the caller cannot reach, which tells a stranger the company
 * exists. Tenancy rule: another tenant's company is a 404, never a 403. Each guard is now
 * `assertCompanyReachable`: 404 "Company not found", byte-identical to a random-UUID company.
 * Only actors that get past the central role policy without a membership reach these guards:
 * an NR firm_admin on an NR client it is not assigned to, and a platform admin (isAdmin) on a
 * company it is not a member of.
 *
 * Role and permission checks (tax.submit, ledger.post, close roles) stay 403 and are not part of
 * this file.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

interface Call {
  label: string;
  method: "get" | "post" | "patch" | "put" | "delete";
  path: (companyId: string) => string;
  body?: unknown | ((companyId: string) => unknown);
  /** Statuses a member with the right role may see (never the company-not-found 404). */
  member: number[];
}

const PERIOD = { periodStart: "2026-01-01", periodEnd: "2026-03-31" };
const ANY_ID = "00000000-0000-4000-8000-000000000001";

const CALLS: Call[] = [
  // vat.routes.ts
  {
    label: "vat workpapers list",
    method: "get",
    path: (c) => `/api/companies/${c}/vat-workpapers`,
    member: [200],
  },
  {
    label: "vat workpaper create",
    method: "post",
    path: (c) => `/api/companies/${c}/vat-workpapers`,
    body: PERIOD,
    member: [201],
  },
  {
    label: "vat adjustments list",
    method: "get",
    path: (c) => `/api/companies/${c}/vat/adjustments?from=2026-01-01&to=2026-03-31`,
    member: [200],
  },
  // vat-autopilot.routes.ts
  {
    label: "autopilot periods list",
    method: "get",
    path: (c) => `/api/vat/autopilot/periods/${c}`,
    member: [200],
  },
  {
    label: "autopilot calculate",
    method: "get",
    path: (c) => `/api/vat/autopilot/calculate/${c}?persist=false`,
    member: [200, 400, 404, 409, 422],
  },
  {
    label: "autopilot period detail",
    method: "get",
    path: (c) => `/api/vat/autopilot/periods/${c}/${ANY_ID}`,
    member: [404],
  },
  {
    label: "autopilot due dates (company filter)",
    method: "get",
    path: (c) => `/api/vat/autopilot/due-dates?companyId=${c}`,
    member: [200],
  },
  {
    label: "autopilot adjustment (body company)",
    method: "post",
    path: () => "/api/vat/autopilot/adjustments",
    body: (c) => ({
      companyId: c,
      periodId: ANY_ID,
      box: "box1aAbuDhabiVat",
      amount: 100,
      reason: "T-179c adjustment",
    }),
    member: [400, 404],
  },
  // corporate-tax.routes.ts
  {
    label: "corporate tax returns list",
    method: "get",
    path: (c) => `/api/companies/${c}/corporate-tax/returns`,
    member: [200],
  },
  {
    label: "corporate tax account tags ensure",
    method: "post",
    path: (c) => `/api/companies/${c}/corporate-tax/account-tags/ensure`,
    body: {},
    member: [200],
  },
  // compliance-calendar.routes.ts
  {
    label: "compliance calendar list",
    method: "get",
    path: (c) => `/api/companies/${c}/compliance-calendar`,
    member: [200],
  },
  {
    label: "compliance calendar generate",
    method: "post",
    path: (c) => `/api/companies/${c}/compliance-calendar/generate`,
    body: { year: 2026 },
    member: [200],
  },
  // compliance-dashboard.routes.ts
  {
    label: "compliance overview",
    method: "get",
    path: (c) => `/api/companies/${c}/compliance/overview`,
    member: [200],
  },
  // month-end.routes.ts
  {
    label: "month-end history",
    method: "get",
    path: (c) => `/api/companies/${c}/month-end/history`,
    member: [200],
  },
  {
    label: "month-end settings update",
    method: "put",
    path: (c) => `/api/companies/${c}/month-end/settings`,
    body: { requireChecklistToLock: false },
    member: [200],
  },
  {
    label: "period lock read",
    method: "get",
    path: (c) => `/api/companies/${c}/period-lock`,
    member: [200],
  },
  // evidence-center.routes.ts
  {
    label: "evidence center",
    method: "get",
    path: (c) => `/api/companies/${c}/evidence-center`,
    member: [200],
  },
  {
    label: "evidence center reviewed request",
    method: "post",
    path: (c) => `/api/companies/${c}/evidence-center/client-request/review`,
    body: {
      recipient: "client@example.com",
      subject: "Documents needed",
      body: "Please send the missing documents.",
      acknowledgedExactContent: true,
    },
    member: [200, 400, 404, 409, 422],
  },
];

type Actor = "firm_admin" | "platform_admin";

async function makeStranger(kind: Actor): Promise<Tenant> {
  return kind === "firm_admin"
    ? h.createSecondTenant({ firmRole: "firm_admin" })
    : h.createSecondTenant({ isAdmin: true });
}

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

function bodyFor(c: Call, companyId: string): unknown {
  return typeof c.body === "function" ? (c.body as (id: string) => unknown)(companyId) : c.body;
}

describe.each<Actor>(["firm_admin", "platform_admin"])(
  "T-179c: %s that cannot reach the company gets the missing-company 404",
  (kind) => {
    it.each(CALLS)("$label", async (c) => {
      // An NR client company: the unassigned firm_admin passes the central policy but is not
      // assigned to it, so only the in-route guard stands between it and the data.
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);

      const missingId = randomUUID();
      const missing = await stranger.as[c.method](c.path(missingId), bodyFor(c, missingId));
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Company not found");

      const foreign = await stranger.as[c.method](
        c.path(owner.company.id),
        bodyFor(c, owner.company.id)
      );
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      expect(foreign.text).not.toContain(owner.company.id);

      // The owner (a member with the right role) is not refused.
      const own = await owner.as[c.method](c.path(owner.company.id), bodyFor(c, owner.company.id));
      expect(c.member, `${c.label} owner: ${own.status} ${own.text}`).toContain(own.status);
      expect(own.body?.message).not.toBe("Company not found");
      expect(own.body?.code).not.toBe("COMPANY_ACCESS_DENIED");
    });
  }
);

describe("T-179c: the by-id VAT autopilot status route hides the period of an unreachable company", () => {
  it.each<Actor>(["firm_admin", "platform_admin"])(
    "%s gets the generic missing-row 404 for an existing period",
    async (kind) => {
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);
      // Seed the period the way the app does (a raw INSERT is absent from the autopilot listing
      // the status PATCH reads its summary from). A registered quarterly filer.
      await h.sql(
        `UPDATE companies SET trn_vat_number = '100000000000003', emirate = 'dubai',
                vat_filing_frequency = 'Quarterly', vat_period_start_month = 1,
                tax_registration_date = '2025-01-01' WHERE id = $1`,
        [owner.company.id]
      );
      const calc = await owner.as.post(`/api/vat/autopilot/calculate/${owner.company.id}`, {
        periodStart: "2026-07-01",
        periodEnd: "2026-09-30",
        frequency: "quarterly",
      });
      expect(calc.status, calc.text).toBe(200);
      const period = { id: calc.body.periodId as string };
      const url = (id: string) => `/api/vat/autopilot/periods/${id}/status`;

      // A missing period id is answered by the central policy: generic "Not found".
      const missing = await stranger.as.patch(url(randomUUID()), {
        companyId: owner.company.id,
        status: "ready",
      });
      expect(missing.status, missing.text).toBe(404);
      expect(missing.body.message).toBe("Not found");

      // An existing period of a company the caller cannot reach answers the same body.
      const foreign = await stranger.as.patch(url(period.id), {
        companyId: owner.company.id,
        status: "ready",
      });
      expect(foreign.status, foreign.text).toBe(404);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      expect(foreign.text).not.toContain(owner.company.id);

      // The owner updates its own period.
      const own = await owner.as.patch(url(period.id), {
        companyId: owner.company.id,
        status: "ready",
      });
      expect(own.status, own.text).toBe(200);
      expect(own.body?.code).not.toBe("COMPANY_ACCESS_DENIED");
    }
  );
});
