/**
 * T-179 batch 8: portal and AI route tenancy 404s.
 *
 * The portal routes (activity logs, document vault, statements, tax-return archive, compliance
 * tasks, messages) used to answer 403 "Access denied" / COMPANY_ACCESS_DENIED to a platform admin
 * or an unassigned NR firm_admin on a company they cannot reach, which tells a stranger the company
 * exists. They now go through assertCompanyReachable: 404 "Company not found", byte-identical to a
 * random-UUID company. The reach check also runs before strictBody on the named-company writes, so a
 * malformed body cannot be told apart either. The AI routes already answered 404; they are pinned
 * here so they cannot regress to a different body than a missing company.
 *
 * Owner controls (a member of the company) are not refused as strangers.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Method = "get" | "post" | "patch" | "put" | "delete";
type Actor = "firm_admin" | "platform_admin";

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

async function makeStranger(kind: Actor): Promise<Tenant> {
  return kind === "firm_admin"
    ? h.createSecondTenant({ firmRole: "firm_admin" })
    : h.createSecondTenant({ isAdmin: true });
}

const ID = randomUUID();
// An unknown field is a 400 under strictBody; the 404 must win over it for an unreachable company.
const INVALID = { bogus: 1 };

interface Call {
  label: string;
  method: Method;
  path: (c: string) => string;
  body?: unknown;
}

const PORTAL_CALLS: Call[] = [
  { label: "activity logs", method: "get", path: (c) => `/api/companies/${c}/activity-logs` },
  { label: "documents list", method: "get", path: (c) => `/api/companies/${c}/documents` },
  {
    label: "documents create",
    method: "post",
    path: (c) => `/api/companies/${c}/documents`,
    body: INVALID,
  },
  {
    label: "customer statement",
    method: "get",
    path: (c) => `/api/companies/${c}/customer-statements/${ID}`,
  },
  {
    label: "customer statement email",
    method: "post",
    path: (c) => `/api/companies/${c}/customer-statements/${ID}/email`,
    body: INVALID,
  },
  {
    label: "supplier statement",
    method: "get",
    path: (c) => `/api/companies/${c}/supplier-statements/${ID}`,
  },
  {
    label: "tax archive list",
    method: "get",
    path: (c) => `/api/companies/${c}/tax-returns-archive`,
  },
  {
    // An invalid body: the 404 must win over the validator's 400.
    label: "tax archive create (invalid body)",
    method: "post",
    path: (c) => `/api/companies/${c}/tax-returns-archive`,
    body: INVALID,
  },
  { label: "tasks list", method: "get", path: (c) => `/api/companies/${c}/compliance-tasks` },
  {
    label: "tasks create (invalid body)",
    method: "post",
    path: (c) => `/api/companies/${c}/compliance-tasks`,
    body: INVALID,
  },
  { label: "messages list", method: "get", path: (c) => `/api/companies/${c}/messages` },
  {
    label: "messages create (invalid body)",
    method: "post",
    path: (c) => `/api/companies/${c}/messages`,
    body: INVALID,
  },
];

const AI_CALLS: Call[] = [
  { label: "ai-gl queue", method: "get", path: (c) => `/api/companies/${c}/ai-gl/queue` },
  { label: "ai-gl stats", method: "get", path: (c) => `/api/companies/${c}/ai-gl/stats` },
  {
    label: "ai-gl scan",
    method: "post",
    path: (c) => `/api/companies/${c}/ai-gl/scan`,
    body: INVALID,
  },
  {
    label: "ai-gl accept",
    method: "post",
    path: (c) => `/api/companies/${c}/ai-gl/queue/${ID}/accept`,
    body: INVALID,
  },
  {
    label: "ai-gl reject",
    method: "post",
    path: (c) => `/api/companies/${c}/ai-gl/queue/${ID}/reject`,
    body: INVALID,
  },
  { label: "anomaly alerts", method: "get", path: (c) => `/api/companies/${c}/anomaly-alerts` },
  {
    label: "bank transactions",
    method: "get",
    path: (c) => `/api/companies/${c}/bank-transactions`,
  },
  { label: "forecasts", method: "get", path: (c) => `/api/companies/${c}/forecasts` },
];

function strangerSuite(title: string, calls: Call[]) {
  describe.each<Actor>(["firm_admin", "platform_admin"])(`T-179g: %s on ${title}`, (kind) => {
    it.each(calls)("$label: foreign company is the missing-company 404", async (c) => {
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "customer" } });
      const stranger = await makeStranger(kind);

      const missing = await stranger.as[c.method](c.path(randomUUID()), c.body);
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);

      const foreign = await stranger.as[c.method](c.path(owner.company.id), c.body);
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(foreign.body.code).not.toBe("COMPANY_ACCESS_DENIED");
      expect(foreign.text).not.toContain(owner.company.id);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
    });
  });
}

strangerSuite("portal routes", PORTAL_CALLS);
strangerSuite("AI routes", AI_CALLS);

describe("T-179g: portal and AI owner controls and by-id rows", () => {
  it("the company owner reads portal and AI data (2xx, not refused as a stranger)", async () => {
    const owner = await h.createTenant({ companyColumns: { company_type: "customer" } });
    for (const path of [
      `/api/companies/${owner.company.id}/activity-logs`,
      `/api/companies/${owner.company.id}/documents`,
      `/api/companies/${owner.company.id}/tax-returns-archive`,
      `/api/companies/${owner.company.id}/compliance-tasks`,
      `/api/companies/${owner.company.id}/messages`,
      `/api/companies/${owner.company.id}/ai-gl/queue`,
      `/api/companies/${owner.company.id}/anomaly-alerts`,
    ]) {
      const res = await owner.as.get(path);
      expect(res.status, `${path}: ${res.text}`).toBeLessThan(300);
    }
  });

  it("a foreign compliance task answers like a missing one, whatever the body", async () => {
    const owner = await h.createTenant({ companyColumns: { company_type: "customer" } });
    const created = await owner.as.post(`/api/companies/${owner.company.id}/compliance-tasks`, {
      title: "File VAT",
      dueDate: "2026-12-31",
    });
    expect(created.status, created.text).toBeLessThan(300);
    const taskId = created.body.id as string;

    for (const kind of ["firm_admin", "platform_admin"] as const) {
      const stranger = await makeStranger(kind);
      for (const method of ["patch", "delete"] as const) {
        const missing = await stranger.as[method](`/api/compliance-tasks/${randomUUID()}`, INVALID);
        const foreign = await stranger.as[method](`/api/compliance-tasks/${taskId}`, INVALID);
        expect(missing.status, `${kind} ${method} missing: ${missing.text}`).toBe(404);
        expect(foreign.status, `${kind} ${method}: ${foreign.text}`).toBe(404);
        expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      }
    }
    const still = await owner.as.get(`/api/companies/${owner.company.id}/compliance-tasks`);
    expect(JSON.stringify(still.body)).toContain(taskId);
  });

  it("a foreign tax-return archive row answers like a missing one, whatever the body", async () => {
    const owner = await h.createTenant({ companyColumns: { company_type: "customer" } });
    const created = await owner.as.post(`/api/companies/${owner.company.id}/tax-returns-archive`, {
      returnType: "vat",
      periodLabel: "Q1 2026",
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
      filingDate: "2026-04-15",
      taxAmount: "100.00",
      paymentStatus: "paid",
    });
    expect(created.status, created.text).toBeLessThan(300);
    const rowId = created.body.id as string;

    for (const kind of ["firm_admin", "platform_admin"] as const) {
      const stranger = await makeStranger(kind);
      for (const method of ["put", "delete"] as const) {
        const missing = await stranger.as[method](
          `/api/tax-returns-archive/${randomUUID()}`,
          INVALID
        );
        const foreign = await stranger.as[method](`/api/tax-returns-archive/${rowId}`, INVALID);
        expect(missing.status, `${kind} ${method} missing: ${missing.text}`).toBe(404);
        expect(foreign.status, `${kind} ${method}: ${foreign.text}`).toBe(404);
        expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      }
    }
  });

  it("a reachable member without the permission keeps 403 (viewer cannot create)", async () => {
    const viewer = await h.createTenant({
      role: "viewer",
      companyColumns: { company_type: "customer" },
    });
    const res = await viewer.as.post(
      `/api/companies/${viewer.company.id}/tax-returns-archive`,
      INVALID
    );
    expect(res.status, res.text).toBe(403);
  });

  it("an assigned NR firm_admin reaches the company (2xx)", async () => {
    const client = await h.createTenant({ companyColumns: { company_type: "customer" } });
    const staff = await h.createSecondTenant({ firmRole: "firm_admin" });
    const { NR_FIRM_ID } = await import("../../server/services/firm/scope");
    await h.sql(
      `INSERT INTO firm_client_links (company_id, firm_id, status) VALUES ($1, $2, 'active')`,
      [client.company.id, NR_FIRM_ID]
    );
    await h.sql(`INSERT INTO firm_staff_assignments (user_id, company_id) VALUES ($1, $2)`, [
      staff.user.id,
      client.company.id,
    ]);
    for (const path of ["compliance-tasks", "messages", "tax-returns-archive"]) {
      const res = await staff.as.get(`/api/companies/${client.company.id}/${path}`);
      expect(res.status, `${path}: ${res.text}`).toBeLessThan(300);
    }
  });
});
