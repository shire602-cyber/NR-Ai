/**
 * T-179 batch 4: the in-route company guards of chasing, reminders, notifications, budgets,
 * analytics and team answered 403 "Access denied" for a company the caller cannot reach, which
 * tells a stranger the company exists. Tenancy rule: another tenant's company is a 404, never a
 * 403. Each guard now answers 404 "Company not found", byte-identical to a random-UUID company.
 * Only actors that get past the central role policy without a membership reach these guards: an
 * NR firm_admin on an NR client it is not assigned to, and a platform admin (isAdmin) on a
 * company it is not a member of.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

interface Call {
  label: string;
  method: "get" | "post" | "patch" | "put" | "delete";
  path: (companyId: string) => string;
  body?: (companyId: string) => unknown;
  /** Statuses a member with the right role may see (never the company-not-found 404). */
  member: number[];
}

const CALLS: Call[] = [
  // chasing.routes.ts
  {
    label: "chasing overdue",
    method: "get",
    path: (c) => `/api/chasing/overdue/${c}`,
    member: [200],
  },
  {
    label: "chasing config update",
    method: "patch",
    path: (c) => `/api/chasing/config/${c}`,
    body: () => ({ chaseFrequencyDays: 10 }),
    member: [200],
  },
  {
    label: "chasing template create",
    method: "post",
    path: (c) => `/api/chasing/templates/${c}`,
    body: () => ({ level: 1, language: "en", body: "Please pay" }),
    member: [200],
  },
  // reminders.routes.ts
  {
    label: "reminder settings list",
    method: "get",
    path: (c) => `/api/companies/${c}/reminder-settings`,
    member: [200],
  },
  {
    label: "reminder setting create",
    method: "post",
    path: (c) => `/api/companies/${c}/reminder-settings`,
    body: () => ({ reminderType: "invoice_overdue" }),
    member: [200],
  },
  {
    label: "reminder logs",
    method: "get",
    path: (c) => `/api/companies/${c}/reminder-logs`,
    member: [200],
  },
  {
    label: "deadlines",
    method: "get",
    path: (c) => `/api/deadlines?companyId=${c}`,
    member: [200],
  },
  // notifications.routes.ts
  {
    label: "notification create",
    method: "post",
    path: () => `/api/notifications`,
    body: (c) => ({ companyId: c, type: "system", title: "Hello", message: "World" }),
    member: [200],
  },
  // budgets.routes.ts
  {
    label: "budget plans list",
    method: "get",
    path: (c) => `/api/companies/${c}/budget-plans`,
    member: [200],
  },
  {
    label: "budget plan create",
    method: "post",
    path: (c) => `/api/companies/${c}/budget-plans`,
    body: () => ({
      name: "FY26",
      fiscalYear: 2026,
      startDate: "2026-01-01",
      endDate: "2026-12-31",
    }),
    member: [201],
  },
  // analytics.routes.ts
  {
    label: "analytics kpis",
    method: "get",
    path: (c) => `/api/analytics/kpis?companyId=${c}`,
    member: [200],
  },
  {
    label: "analytics forecasts",
    method: "get",
    path: (c) => `/api/analytics/forecasts?companyId=${c}`,
    member: [200],
  },
  {
    label: "analytics event",
    method: "post",
    path: () => `/api/analytics/event`,
    body: (c) => ({ eventType: "page_view", eventName: "home", companyId: c }),
    member: [200],
  },
  // team.routes.ts
  { label: "team list", method: "get", path: (c) => `/api/companies/${c}/team`, member: [200] },
  { label: "team me", method: "get", path: (c) => `/api/companies/${c}/team/me`, member: [200] },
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

describe.each<Actor>(["firm_admin", "platform_admin"])(
  "T-179d: %s that cannot reach the company gets the missing-company 404",
  (kind) => {
    it.each(CALLS)("$label", async (c) => {
      // An NR client company: the unassigned firm_admin passes the central policy but is not
      // assigned to it, so only the in-route guard stands between it and the data.
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);

      const missingId = randomUUID();
      const missing = await stranger.as[c.method](c.path(missingId), c.body?.(missingId));
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Company not found");

      const foreign = await stranger.as[c.method](
        c.path(owner.company.id),
        c.body?.(owner.company.id)
      );
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      expect(foreign.text).not.toContain(owner.company.id);

      // The owner (a member with the right role) is not refused.
      const own = await owner.as[c.method](c.path(owner.company.id), c.body?.(owner.company.id));
      expect(c.member, `${c.label} owner: ${own.status} ${own.text}`).toContain(own.status);
      expect(own.body?.message).not.toBe("Company not found");
      expect(own.body?.code).not.toBe("COMPANY_ACCESS_DENIED");
    });
  }
);
