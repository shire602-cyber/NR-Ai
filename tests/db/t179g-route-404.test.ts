/**
 * T-179 batch 7: payroll and document-chasing tenancy 404s.
 *
 * Named-company routes (/api/companies/:companyId/...) used to answer 403 "Access denied" (payroll)
 * or 403 {message} (document chasing) for a company the caller cannot reach, which tells a stranger
 * the company exists. Both guards now go through assertCompanyReachable: 404 "Company not found",
 * byte-identical to a random-UUID company, for an unassigned NR firm_admin and a platform admin
 * (both pass the central policy once the company resolves).
 *
 * By-id helpers (employee, payroll run/item, leave type/request, settlement, pension payment,
 * document requirement) answer exactly 404 NOT_FOUND "Not found" for a missing row and for another
 * tenant's row, with no per-entity code that would tell the two apart.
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

async function linkToNrFirm(companyId: string) {
  const { NR_FIRM_ID } = await import("../../server/services/firm/scope");
  await h.sql(
    `INSERT INTO firm_client_links (company_id, firm_id, status) VALUES ($1, $2, 'active')`,
    [companyId, NR_FIRM_ID]
  );
}

const DOC = randomUUID();

interface Call {
  label: string;
  method: Method;
  path: (c: string) => string;
  body?: unknown;
}

// ─── Payroll: named company ─────────────────────────────────────────────────

const PAYROLL_COMPANY_CALLS: Call[] = [
  { label: "employees list", method: "get", path: (c) => `/api/companies/${c}/employees` },
  {
    label: "employees create",
    method: "post",
    path: (c) => `/api/companies/${c}/employees`,
    body: { fullName: "Stranger Hire" },
  },
  { label: "runs list", method: "get", path: (c) => `/api/companies/${c}/payroll-runs` },
  {
    label: "runs create",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll-runs`,
    body: { periodMonth: 3, periodYear: 2026 },
  },
  {
    label: "sif validate",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/sif/validate`,
    body: { content: "EDR" },
  },
  {
    label: "wps settings get",
    method: "get",
    path: (c) => `/api/companies/${c}/payroll/wps-settings`,
  },
  {
    label: "wps settings put",
    method: "put",
    path: (c) => `/api/companies/${c}/payroll/wps-settings`,
    body: { wpsAgentId: "AG1" },
  },
  {
    label: "opening gratuity",
    method: "get",
    path: (c) => `/api/companies/${c}/payroll/opening-gratuity`,
  },
  {
    label: "opening gratuity book",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/opening-gratuity/book`,
    body: {},
  },
  {
    label: "payroll settings get",
    method: "get",
    path: (c) => `/api/companies/${c}/payroll/settings`,
  },
  {
    label: "payroll settings put",
    method: "put",
    path: (c) => `/api/companies/${c}/payroll/settings`,
    body: { adviserNote: "x" },
  },
  {
    label: "leave types list",
    method: "get",
    path: (c) => `/api/companies/${c}/payroll/leave-types`,
  },
  {
    label: "leave types create",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/leave-types`,
    body: {
      code: "study",
      nameEn: "Study leave",
      isPaid: true,
      annualEntitlementDays: 5,
      accrualMethod: "annual",
    },
  },
  {
    label: "leave requests list",
    method: "get",
    path: (c) => `/api/companies/${c}/payroll/leave-requests`,
  },
  {
    label: "leave requests create",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/leave-requests`,
    body: { employeeId: DOC, leaveTypeId: DOC, startDate: "2026-03-01", endDate: "2026-03-02" },
  },
  {
    label: "leave decision",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/leave-requests/${DOC}/decision`,
    body: { decision: "approve" },
  },
  {
    label: "settlements list",
    method: "get",
    path: (c) => `/api/companies/${c}/payroll/settlements`,
  },
  {
    label: "settlements preview",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/settlements/preview`,
    body: { employeeId: DOC, terminationDate: "2026-03-31", reason: "Resigned" },
  },
  {
    label: "settlements create",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/settlements`,
    body: { employeeId: DOC, terminationDate: "2026-03-31", reason: "Resigned" },
  },
  {
    label: "settlement pay",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/settlements/${DOC}/pay`,
    body: { paymentAccountId: DOC, paymentDate: "2026-03-31" },
  },
  {
    label: "pension liability",
    method: "get",
    path: (c) => `/api/companies/${c}/payroll/pension-liability`,
  },
  {
    label: "pension payments list",
    method: "get",
    path: (c) => `/api/companies/${c}/payroll/pension-payments`,
  },
  {
    label: "pension payments create",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/pension-payments`,
    body: { fund: "gpssa", amount: "10.00", paymentDate: "2026-03-31", paymentAccountId: DOC },
  },
  {
    label: "pension payment reverse",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/pension-payments/${DOC}/reverse`,
    body: { reason: "Mistake" },
  },
  { label: "expiries", method: "get", path: (c) => `/api/companies/${c}/payroll/expiries` },
  {
    label: "expiries scan",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/expiries/scan`,
    body: {},
  },
  {
    label: "gratuity calculator",
    method: "post",
    path: (c) => `/api/companies/${c}/payroll/gratuity-calculator`,
    body: { employeeId: DOC },
  },
];

describe.each<Actor>(["firm_admin", "platform_admin"])(
  "T-179g: %s that cannot reach the company gets the missing-company 404 (payroll)",
  (kind) => {
    it.each(PAYROLL_COMPANY_CALLS)("$label", async (c) => {
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);

      const missingId = randomUUID();
      const missing = await stranger.as[c.method](c.path(missingId), c.body);
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Company not found");

      const foreign = await stranger.as[c.method](c.path(owner.company.id), c.body);
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(foreign.body.code).not.toBe("COMPANY_ACCESS_DENIED");
      expect(foreign.text).not.toContain(owner.company.id);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));

      // The owner is not refused as a stranger.
      const own = await owner.as[c.method](c.path(owner.company.id), c.body);
      expect(own.body?.message, `${c.label} owner: ${own.status} ${own.text}`).not.toBe(
        "Company not found"
      );
      expect(own.body?.code).not.toBe("COMPANY_ACCESS_DENIED");
      expect(own.status).not.toBe(403);
    });
  }
);

// ─── Document chasing: named company (NR firm management only) ──────────────

const CHASE_COMPANY_CALLS: Call[] = [
  {
    label: "requirements list",
    method: "get",
    path: (c) => `/api/companies/${c}/document-requirements`,
  },
  {
    label: "requirements create",
    method: "post",
    path: (c) => `/api/companies/${c}/document-requirements`,
    body: { documentType: "bank_statement", dueDate: "2026-12-31" },
  },
  {
    label: "requirements patch",
    method: "patch",
    path: (c) => `/api/companies/${c}/document-requirements/${DOC}`,
    body: { notes: "x" },
  },
  { label: "chase queue", method: "get", path: (c) => `/api/companies/${c}/document-chases/queue` },
  {
    label: "chase history",
    method: "get",
    path: (c) => `/api/companies/${c}/document-chases/history/${DOC}`,
  },
  {
    label: "chase send",
    method: "post",
    path: (c) => `/api/companies/${c}/document-chases/send/${DOC}`,
    body: {},
  },
  {
    label: "chase bulk send",
    method: "post",
    path: (c) => `/api/companies/${c}/document-chases/bulk-send`,
    body: {},
  },
  {
    label: "chase effectiveness",
    method: "get",
    path: (c) => `/api/companies/${c}/document-chases/effectiveness`,
  },
];

describe.each<Actor>(["firm_admin", "platform_admin"])(
  "T-179g: %s that cannot reach the company gets the missing-company 404 (document chasing)",
  (kind) => {
    it.each(CHASE_COMPANY_CALLS)("$label", async (c) => {
      const client = await h.createTenant({ companyColumns: { company_type: "customer" } });
      const stranger = await makeStranger(kind);

      const missingId = randomUUID();
      const missing = await stranger.as[c.method](c.path(missingId), c.body);
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Company not found");

      const foreign = await stranger.as[c.method](c.path(client.company.id), c.body);
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(foreign.text).not.toContain(client.company.id);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
    });
  }
);

describe("T-179g: document chasing stays firm-only and reachable for in-scope staff", () => {
  it("a customer owner is still refused 403 on their own company", async () => {
    const owner = await h.createTenant();
    const res = await owner.as.get(`/api/companies/${owner.company.id}/document-requirements`);
    expect(res.status, res.text).toBe(403);
  });

  it("a linked NR firm_owner reaches the company; by-id requirement misses are one generic 404", async () => {
    const staff = await h.createTenant({ firmRole: "firm_owner" });
    const clientA = await h.createSecondTenant({ companyColumns: { company_type: "customer" } });
    const clientB = await h.createSecondTenant({ companyColumns: { company_type: "customer" } });
    await linkToNrFirm(clientA.company.id);
    await linkToNrFirm(clientB.company.id);

    const list = await staff.as.get(`/api/companies/${clientA.company.id}/document-requirements`);
    expect(list.status, list.text).toBeLessThan(300);

    const reqB = await staff.as.post(`/api/companies/${clientB.company.id}/document-requirements`, {
      documentType: "bank_statement",
      dueDate: "2026-12-31",
    });
    expect(reqB.status, reqB.text).toBe(201);
    const reqA = await staff.as.post(`/api/companies/${clientA.company.id}/document-requirements`, {
      documentType: "bank_statement",
      dueDate: "2026-12-31",
    });
    expect(reqA.status, reqA.text).toBe(201);

    const base = `/api/companies/${clientA.company.id}`;
    const byId: Array<{
      label: string;
      method: Method;
      path: (id: string) => string;
      body: unknown;
    }> = [
      {
        label: "patch",
        method: "patch",
        path: (id) => `${base}/document-requirements/${id}`,
        body: { description: "n" },
      },
      {
        label: "send",
        method: "post",
        path: (id) => `${base}/document-chases/send/${id}`,
        body: {},
      },
    ];
    for (const c of byId) {
      const missing = await staff.as[c.method](c.path(randomUUID()), c.body);
      const foreign = await staff.as[c.method](c.path(reqB.body.id), c.body);
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(missing.body).toMatchObject({ code: "NOT_FOUND", message: "Not found" });
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      // Own row is reachable.
      const own = await staff.as[c.method](c.path(reqA.body.id), c.body);
      expect(own.status, `${c.label} own: ${own.text}`).toBeLessThan(300);
    }
  });
});

// ─── Payroll: by-id helpers ─────────────────────────────────────────────────

describe("T-179g: payroll by-id helpers answer one generic 404", () => {
  let rowSeq = 0;

  async function newEmployee(owner: Tenant): Promise<string> {
    const r = await owner.as.post(`/api/companies/${owner.company.id}/employees`, {
      fullName: `Row ${++rowSeq}`,
    });
    expect(r.status, r.text).toBe(201);
    return r.body.id;
  }

  async function newRun(owner: Tenant): Promise<string> {
    const n = ++rowSeq;
    const r = await owner.as.post(`/api/companies/${owner.company.id}/payroll-runs`, {
      periodMonth: ((n - 1) % 12) + 1,
      periodYear: 2000 + Math.floor((n - 1) / 12) + 20,
    });
    expect(r.status, r.text).toBe(201);
    return r.body.id;
  }

  async function newItem(owner: Tenant): Promise<string> {
    await newEmployee(owner);
    const runId = await newRun(owner);
    const calc = await owner.as.post(`/api/payroll-runs/${runId}/calculate`, {});
    expect(calc.status, calc.text).toBeLessThan(300);
    const items = await owner.as.get(`/api/payroll-runs/${runId}/items`);
    expect(items.status, items.text).toBe(200);
    expect(items.body.length).toBeGreaterThan(0);
    return items.body[0].id;
  }

  interface ByIdCall {
    label: string;
    kind: "employee" | "run" | "item";
    method: Method;
    path: (id: string) => string;
    body?: unknown;
    /** Statuses the owner may legitimately get (default: any below 300). */
    ownerOk?: number[];
  }

  const BY_ID: ByIdCall[] = [
    { label: "employee get", kind: "employee", method: "get", path: (i) => `/api/employees/${i}` },
    {
      label: "employee patch",
      kind: "employee",
      method: "patch",
      path: (i) => `/api/employees/${i}`,
      body: { designation: "Clerk" },
    },
    {
      label: "employee salary history",
      kind: "employee",
      method: "get",
      path: (i) => `/api/employees/${i}/salary-history`,
    },
    {
      label: "employee leave balances",
      kind: "employee",
      method: "get",
      path: (i) => `/api/employees/${i}/leave-balances`,
    },
    {
      label: "employee terminate",
      kind: "employee",
      method: "post",
      path: (i) => `/api/employees/${i}/terminate`,
      body: { terminationDate: "2026-03-31", reason: "Resigned" },
    },
    {
      label: "employee archive",
      kind: "employee",
      method: "post",
      path: (i) => `/api/employees/${i}/archive`,
      body: {},
    },
    {
      label: "employee delete",
      kind: "employee",
      method: "delete",
      path: (i) => `/api/employees/${i}`,
    },
    { label: "run get", kind: "run", method: "get", path: (i) => `/api/payroll-runs/${i}` },
    {
      label: "run patch",
      kind: "run",
      method: "patch",
      path: (i) => `/api/payroll-runs/${i}`,
      body: { notes: "n" },
    },
    {
      label: "run calculate",
      kind: "run",
      method: "post",
      path: (i) => `/api/payroll-runs/${i}/calculate`,
      body: {},
      // The fixture employee has no salary data, so a real owner gets 422 NO_ACTIVE_EMPLOYEES.
      ownerOk: [200, 422],
    },
    {
      label: "run approve",
      kind: "run",
      method: "post",
      path: (i) => `/api/payroll-runs/${i}/approve`,
      body: {},
      ownerOk: [200, 409],
    },
    {
      label: "run pay",
      kind: "run",
      method: "post",
      path: (i) => `/api/payroll-runs/${i}/pay`,
      body: { paymentAccountId: DOC, paymentDate: "2026-03-31" },
      ownerOk: [400, 404, 409, 422],
    },
    {
      label: "run unpay",
      kind: "run",
      method: "post",
      path: (i) => `/api/payroll-runs/${i}/unpay`,
      body: { reason: "x" },
      ownerOk: [400, 409],
    },
    {
      label: "run unapprove",
      kind: "run",
      method: "post",
      path: (i) => `/api/payroll-runs/${i}/unapprove`,
      body: { reason: "x" },
      ownerOk: [400, 409],
    },
    { label: "run items", kind: "run", method: "get", path: (i) => `/api/payroll-runs/${i}/items` },
    {
      label: "run sif prevalidation",
      kind: "run",
      method: "get",
      path: (i) => `/api/payroll-runs/${i}/sif-prevalidation`,
      ownerOk: [200, 409, 422],
    },
    {
      label: "run generate sif get",
      kind: "run",
      method: "get",
      path: (i) => `/api/payroll-runs/${i}/generate-sif`,
      ownerOk: [200, 409, 422],
    },
    {
      label: "run generate sif post",
      kind: "run",
      method: "post",
      path: (i) => `/api/payroll-runs/${i}/generate-sif`,
      body: {},
      ownerOk: [204, 409, 422],
    },
    {
      label: "run wps status",
      kind: "run",
      method: "post",
      path: (i) => `/api/payroll-runs/${i}/wps-status`,
      body: { wpsStatus: "submitted" },
      ownerOk: [200, 409, 422],
    },
    {
      label: "run wps events",
      kind: "run",
      method: "get",
      path: (i) => `/api/payroll-runs/${i}/wps-events`,
    },
    {
      label: "run gpssa export",
      kind: "run",
      method: "get",
      path: (i) => `/api/payroll-runs/${i}/gpssa-export`,
      ownerOk: [200, 409, 422],
    },
    {
      label: "run payslips",
      kind: "run",
      method: "get",
      path: (i) => `/api/payroll-runs/${i}/payslips`,
      ownerOk: [200, 409, 422],
    },
    {
      label: "run payslips email",
      kind: "run",
      method: "post",
      path: (i) => `/api/payroll-runs/${i}/payslips/email`,
      body: {},
      ownerOk: [200, 202, 409, 422],
    },
    {
      label: "item patch",
      kind: "item",
      method: "patch",
      path: (i) => `/api/payroll-items/${i}`,
      body: { deductionNotes: "n" },
    },
    {
      label: "item payslip pdf",
      kind: "item",
      method: "get",
      path: (i) => `/api/payroll-items/${i}/payslip.pdf`,
      ownerOk: [200, 409, 422],
    },
    {
      label: "item payslip link",
      kind: "item",
      method: "post",
      path: (i) => `/api/payroll-items/${i}/payslip-link`,
      body: {},
      ownerOk: [201, 409, 422],
    },
  ];

  describe.each<Actor>(["firm_admin", "platform_admin"])("%s stranger", (kind) => {
    it.each(BY_ID)("$label", async (c) => {
      const owner = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);
      const id =
        c.kind === "employee"
          ? await newEmployee(owner)
          : c.kind === "run"
            ? await newRun(owner)
            : await newItem(owner);

      const missing = await stranger.as[c.method](c.path(randomUUID()), c.body);
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body).toMatchObject({ code: "NOT_FOUND", message: "Not found" });

      const foreign = await stranger.as[c.method](c.path(id), c.body);
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(foreign.text).not.toContain(owner.company.id);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));

      // Owner control: the row is reachable (never the generic 404 or a 403).
      const own = await owner.as[c.method](c.path(id), c.body);
      const ok = c.ownerOk ? c.ownerOk.includes(own.status) : own.status < 300;
      expect(ok, `${c.label} owner: ${own.status} ${own.text}`).toBe(true);
      expect(own.body?.message).not.toBe("Not found");
    });
  });

  it("leave type, leave request, settlement and pension payment ids inside an owned company are generic", async () => {
    const owner = await h.createTenant({ companyColumns: { company_type: "client" } });
    const c = `/api/companies/${owner.company.id}`;
    const emp = await newEmployee(owner);

    const missingEmp = await owner.as.post(`${c}/payroll/leave-requests`, {
      employeeId: randomUUID(),
      leaveTypeId: randomUUID(),
      startDate: "2026-03-01",
      endDate: "2026-03-02",
    });
    const missingType = await owner.as.post(`${c}/payroll/leave-requests`, {
      employeeId: emp,
      leaveTypeId: randomUUID(),
      startDate: "2026-03-01",
      endDate: "2026-03-02",
    });
    const missingDecision = await owner.as.post(
      `${c}/payroll/leave-requests/${randomUUID()}/decision`,
      { decision: "approve" }
    );
    const badDecision = await owner.as.post(`${c}/payroll/leave-requests/nope/decision`, {
      decision: "approve",
    });
    const missingSettlement = await owner.as.post(`${c}/payroll/settlements/${randomUUID()}/pay`, {
      paymentAccountId: randomUUID(),
      paymentDate: "2026-03-31",
    });
    const missingPension = await owner.as.post(
      `${c}/payroll/pension-payments/${randomUUID()}/reverse`,
      { reason: "x" }
    );
    const settlementEmp = await owner.as.post(`${c}/payroll/settlements/preview`, {
      employeeId: randomUUID(),
      terminationDate: "2026-03-31",
      reason: "Resigned",
    });
    const gratuityEmp = await owner.as.post(`${c}/payroll/gratuity-calculator`, {
      employeeId: randomUUID(),
    });
    for (const [label, res] of Object.entries({
      missingEmp,
      missingType,
      missingDecision,
      badDecision,
      missingSettlement,
      missingPension,
      settlementEmp,
      gratuityEmp,
    })) {
      expect(res.status, `${label}: ${res.text}`).toBe(404);
      expect(res.body, label).toMatchObject({ code: "NOT_FOUND", message: "Not found" });
    }
  });

  it("a linked NR firm_owner still reaches a client's payroll settings (no 404 for in-scope staff)", async () => {
    const staff = await h.createTenant({ firmRole: "firm_owner" });
    const client = await h.createSecondTenant({ companyColumns: { company_type: "customer" } });
    await linkToNrFirm(client.company.id);
    const res = await staff.as.get(`/api/companies/${client.company.id}/payroll/settings`);
    expect(res.status, res.text).toBe(200);
  });
});
