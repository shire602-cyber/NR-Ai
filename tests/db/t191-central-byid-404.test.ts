/**
 * T-191: the by-id and named-company existence oracle is closed centrally for bypass actors.
 *
 * Route middleware that runs before a route's own helper (strictBody, requireCustomer) used to
 * answer 400/403 for another tenant's EXISTING row or company, while a missing id got the central
 * 404. companyRolePolicy now checks that a bypass actor (platform admin, NR firm_owner/firm_admin)
 * can reach the resolved company before next(): a row-resolved request answers 404 "Not found",
 * a named-company request 404 "Company not found", byte-identical to a missing target. Actors who
 * can reach the company (owner, assigned firm_admin) keep their normal answer.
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
type Method = "post" | "put" | "patch";

interface Rows {
  bill: string;
  claim: string;
  backup: string;
  asset: string;
  center: string;
  entry: string;
  company: string;
}

interface Call {
  label: string;
  method: Method;
  /** id is a row id for row calls, the company id for named calls. */
  path: (id: string) => string;
  body: unknown;
  row: keyof Rows;
}

const BAD = { notARealField: true };

const CALLS: Call[] = [
  {
    label: "bill reject",
    method: "post",
    path: (i) => `/api/bills/${i}/reject`,
    body: {},
    row: "bill",
  },
  { label: "bill patch", method: "patch", path: (i) => `/api/bills/${i}`, body: BAD, row: "bill" },
  {
    label: "expense claim update",
    method: "patch",
    path: (i) => `/api/expense-claims/${i}`,
    body: BAD,
    row: "claim",
  },
  {
    label: "backup restore",
    method: "post",
    path: (i) => `/api/backups/${i}/restore`,
    body: BAD,
    row: "backup",
  },
  {
    label: "fixed asset patch",
    method: "patch",
    path: (i) => `/api/fixed-assets/${i}`,
    body: BAD,
    row: "asset",
  },
  {
    label: "cost center put",
    method: "put",
    path: (i) => `/api/cost-centers/${i}`,
    body: BAD,
    row: "center",
  },
  {
    label: "journal put",
    method: "put",
    path: (i) => `/api/journal/${i}`,
    body: BAD,
    row: "entry",
  },
  // Named-company paths: strictBody runs before the in-handler reachability check.
  {
    label: "payroll employee create",
    method: "post",
    path: (i) => `/api/companies/${i}/employees`,
    body: {},
    row: "company",
  },
  {
    label: "bank connection create",
    method: "post",
    path: (i) => `/api/companies/${i}/bank-connections`,
    body: {},
    row: "company",
  },
];

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

async function makeStranger(kind: Actor): Promise<Tenant> {
  return kind === "firm_admin"
    ? h.createSecondTenant({ firmRole: "firm_admin", planId: "enterprise" })
    : h.createSecondTenant({ isAdmin: true, planId: "enterprise" });
}

async function seedRows(owner: Tenant): Promise<Rows> {
  const base = `/api/companies/${owner.company.id}`;
  const office = await accountByCode(owner, "1210");
  const bill = await owner.as.post(`${base}/bills`, {
    vendor_name: "Office Supplies LLC",
    vendor_trn: "100000000000029",
    bill_number: `T191-${randomUUID().slice(0, 8)}`,
    bill_date: "2026-01-01",
    due_date: "2026-12-31",
    line_items: [
      { description: "Desk", quantity: 1, unit_price: 600, vat_rate: 5, account_id: office.id },
    ],
  });
  expect(bill.status, bill.text).toBe(200);
  const claim = await owner.as.post(`${base}/expense-claims`, { title: "Travel" });
  expect(claim.status, claim.text).toBe(200);
  const backup = await owner.as.post(`${base}/backups`, { name: "T191 backup" });
  expect(backup.status, backup.text).toBe(201);
  const bank = await accountByCode(owner, "1020");
  const asset = await owner.as.post(`${base}/fixed-assets`, {
    assetName: "Laptop",
    category: "Computer Equipment",
    purchaseDate: "2026-01-15",
    purchaseCost: 12000,
    usefulLifeYears: 5,
    paymentAccountId: bank.id,
  });
  expect(asset.status, asset.text).toBe(201);
  const center = await owner.as.post(`${base}/cost-centers`, { code: "CC1", name: "Ops" });
  expect(center.status, center.text).toBe(201);
  const cash = await accountByCode(owner, "1010");
  const expense = await accountByCode(owner, "5120");
  const entry = await postJournalEntry(owner, {
    date: "2026-03-02",
    lines: [
      { accountId: expense.id, debit: 100 },
      { accountId: cash.id, credit: 100 },
    ],
  });
  return {
    bill: bill.body.id,
    claim: claim.body.id,
    backup: backup.body.id,
    asset: asset.body.id,
    center: center.body.id,
    entry: entry.id,
    company: owner.company.id,
  };
}

describe.each(["enforce", "report"] as const)("T-191 RBAC_ENFORCE=%s", (mode) => {
  describe.each<Actor>(["firm_admin", "platform_admin"])("%s stranger", (kind) => {
    it("answers a foreign existing target exactly like a missing one", async () => {
      process.env.RBAC_ENFORCE = mode;
      // A plain customer company: no firm link, so an unreachable actor gets the tenancy 404.
      const owner = await h.createTenant({ planId: "enterprise" });
      const stranger = await makeStranger(kind);
      const rows = await seedRows(owner);

      for (const c of CALLS) {
        const missing = await stranger.as[c.method](c.path(randomUUID()), c.body);
        const foreign = await stranger.as[c.method](c.path(rows[c.row]), c.body);
        expect(foreign.text).not.toContain(owner.company.id);
        if (mode === "report") {
          // Report mode logs and lets the request through to route validation: not the central 404.
          expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(400);
          continue;
        }
        const expected = c.row === "company" ? "Company not found" : "Not found";
        expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
        expect(missing.body.message).toBe(expected);
        expect(missing.body.code).toBe("NOT_FOUND");
        expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
        expect(stripRequestId(foreign.body), c.label).toEqual(stripRequestId(missing.body));
        expect(foreign.text).not.toContain(rows[c.row]);
      }
    });
  });

  it("an unassigned firm_admin on an NR client company: named paths 404, e-invoicing keeps its 403", async () => {
    process.env.RBAC_ENFORCE = mode;
    const owner = await h.createTenant({
      planId: "enterprise",
      companyColumns: { company_type: "client" },
    });
    const stranger = await makeStranger("firm_admin");
    const rows = await seedRows(owner);
    for (const c of CALLS) {
      const r = await stranger.as[c.method](c.path(rows[c.row]), c.body);
      if (mode === "report") {
        expect(r.status, `${c.label}: ${r.text}`).toBe(400);
        continue;
      }
      expect(r.status, `${c.label}: ${r.text}`).toBe(404);
      expect(r.body.code).toBe("NOT_FOUND");
      expect(r.body.message).toBe(c.row === "company" ? "Company not found" : "Not found");
      expect(r.text).not.toContain(owner.company.id);
    }
    // The e-invoicing guard answers for firm-linked staff exactly as before.
    const provider = await stranger.as.get(
      `/api/companies/${owner.company.id}/einvoicing/provider`
    );
    expect(provider.status, provider.text).toBe(403);
    expect(provider.body.code).toBe("COMPANY_ACCESS_DENIED");
  });

  it("a non-member platform admin still reaches the team and e-invoicing guards", async () => {
    process.env.RBAC_ENFORCE = mode;
    const owner = await h.createTenant({ planId: "enterprise" });
    const admin = await makeStranger("platform_admin");
    const provider = await admin.as.get(`/api/companies/${owner.company.id}/einvoicing/provider`);
    expect(provider.status, provider.text).toBe(200);
    // A team write is answered by scopedCompanyPermissionFailure (platform admin reach), not 404.
    const invitee = await h.createTenant();
    const invite = await admin.as.post(`/api/companies/${owner.company.id}/team/invite`, {
      email: invitee.email,
      role: "viewer",
    });
    expect(invite.status, invite.text).toBe(201);
  });

  it("the owner and an assigned firm_admin keep their normal answer", async () => {
    process.env.RBAC_ENFORCE = mode;
    const owner = await h.createTenant({
      planId: "enterprise",
      companyColumns: { company_type: "client" },
    });
    const assigned = await h.createSecondTenant({ firmRole: "firm_admin", planId: "enterprise" });
    await h.sql(`INSERT INTO firm_staff_assignments (user_id, company_id) VALUES ($1, $2)`, [
      assigned.user.id,
      owner.company.id,
    ]);
    const rows = await seedRows(owner);

    for (const c of CALLS) {
      const own = await owner.as[c.method](c.path(rows[c.row]), c.body);
      expect(own.status, `${c.label} owner: ${own.text}`).toBe(400);
      const staff = await assigned.as[c.method](c.path(rows[c.row]), c.body);
      expect(staff.status, `${c.label} assigned: ${staff.text}`).toBe(400);
    }
  });

  it("a platform admin keeps access to its own company", async () => {
    process.env.RBAC_ENFORCE = mode;
    const admin = await h.createTenant({ isAdmin: true, planId: "enterprise" });
    const rows = await seedRows(admin);
    for (const c of CALLS) {
      const own = await admin.as[c.method](c.path(rows[c.row]), c.body);
      expect(own.status, `${c.label} platform admin own: ${own.text}`).toBe(400);
    }
  });
});
