/**
 * T-181 batch 3: the by-id row-existence oracle is closed for bypass actors in the expense-claim,
 * bill (bill-pay) and backup helpers.
 *
 * Same contract as t180/t181: bypass actors (platform admin, unassigned NR firm_admin) pass the
 * central role policy for an existing row in a company they cannot reach, so the route's own
 * by-id helper (loadClaim, loadBill, backupFor) is the only check. Its missing AND foreign branch
 * must answer the central lookup answer ("Not found", code NOT_FOUND), in RBAC_ENFORCE=enforce
 * and in report mode (where the central policy lets a missing id through to the route).
 *
 * Each case seeds one fresh row in the owner's company. The stranger calls the route with a
 * missing id and with the foreign id (bodies must match minus requestId); then the owner calls the
 * same route on the same row and must succeed, which proves the foreign id named a live row that
 * the stranger's call left untouched.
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
type Method = "get" | "post" | "put" | "patch" | "delete";

/** A tiny but well-formed PDF (the upload guard sniffs %PDF-). */
const PDF = `data:application/pdf;base64,${Buffer.from(
  "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"
).toString("base64")}`;

interface Ctx {
  owner: Tenant;
  stranger: Tenant;
}

interface Seeded {
  id: string;
  /** A second id in the path (item id, payment id). */
  extra?: string;
}

interface Call {
  label: string;
  method: Method;
  path: (id: string, extra?: string) => string;
  body?: (ctx: Ctx) => unknown;
  seed: (owner: Tenant) => Promise<Seeded>;
  /** The owner's own call: default is any 2xx. */
  ownerOk?: (status: number) => boolean;
}

const claimItem = (over: Record<string, unknown> = {}) => ({
  expense_date: "2026-03-10",
  category: "Travel",
  description: "Taxi to client",
  amount: 100,
  vat_amount: 5,
  has_tax_invoice: true,
  ...over,
});

async function createClaim(owner: Tenant, items: Record<string, unknown>[] = [claimItem()]) {
  const res = await owner.as.post(`/api/companies/${owner.company.id}/expense-claims`, {
    title: "March travel",
    items,
  });
  expect(res.status, res.text).toBe(200);
  return res.body;
}

async function claimIn(owner: Tenant, state: "draft" | "submitted" | "approved"): Promise<Seeded> {
  const claim = await createClaim(owner);
  if (state !== "draft") {
    const s = await owner.as.post(`/api/expense-claims/${claim.id}/submit`, {});
    expect(s.status, s.text).toBe(200);
  }
  if (state === "approved") {
    const a = await owner.as.post(`/api/expense-claims/${claim.id}/approve`, {});
    expect(a.status, a.text).toBe(200);
  }
  return { id: claim.id };
}

async function claimWithReceipt(owner: Tenant): Promise<Seeded> {
  const up = await owner.as.post(`/api/companies/${owner.company.id}/expense-claims/receipts`, {
    file: PDF,
    filename: "taxi.pdf",
  });
  expect(up.status, up.text).toBe(201);
  const claim = await createClaim(owner, [claimItem({ receipt_ref: up.body.receipt_ref })]);
  return { id: claim.id, extra: claim.items[0].id };
}

const billPayload = (over: Record<string, unknown> = {}) => ({
  vendor_name: "Acme Hosting LLC",
  vendor_trn: "100000000000003",
  bill_number: `B-${randomUUID().slice(0, 8)}`,
  bill_date: "2026-03-15",
  due_date: "2026-04-14",
  line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  ...over,
});

async function billIn(
  owner: Tenant,
  state: "draft" | "pending" | "approved",
  over: Record<string, unknown> = {}
): Promise<Seeded> {
  const b = await owner.as.post(
    `/api/companies/${owner.company.id}/bills`,
    billPayload({ ...(state === "draft" ? { save_as_draft: true } : {}), ...over })
  );
  expect(b.status, b.text).toBe(200);
  if (state === "approved") {
    const a = await owner.as.post(`/api/bills/${b.body.id}/approve`, {});
    expect(a.status, a.text).toBe(200);
  }
  return { id: b.body.id };
}

async function billWithPayment(owner: Tenant): Promise<Seeded> {
  const { id } = await billIn(owner, "approved");
  const p = await owner.as.post(`/api/bills/${id}/payments`, {
    payment_date: "2026-03-20",
    amount: 100,
  });
  expect(p.status, p.text).toBe(200);
  return { id, extra: p.body.payment.id };
}

async function backupFor(owner: Tenant): Promise<Seeded> {
  const b = await owner.as.post(`/api/companies/${owner.company.id}/backups`, { name: "T181C" });
  expect(b.status, b.text).toBe(201);
  return { id: b.body.id };
}

const CALLS: Call[] = [
  // loadClaim (expense-claims.routes)
  {
    label: "claim get",
    method: "get",
    path: (id) => `/api/expense-claims/${id}`,
    seed: (o) => claimIn(o, "draft"),
  },
  {
    label: "claim update",
    method: "patch",
    path: (id) => `/api/expense-claims/${id}`,
    body: () => ({ title: "Renamed claim" }),
    seed: (o) => claimIn(o, "draft"),
  },
  {
    label: "claim delete",
    method: "delete",
    path: (id) => `/api/expense-claims/${id}`,
    seed: (o) => claimIn(o, "draft"),
  },
  {
    label: "claim submit",
    method: "post",
    path: (id) => `/api/expense-claims/${id}/submit`,
    body: () => ({}),
    seed: (o) => claimIn(o, "draft"),
  },
  {
    label: "claim approve",
    method: "post",
    path: (id) => `/api/expense-claims/${id}/approve`,
    body: () => ({}),
    seed: (o) => claimIn(o, "submitted"),
  },
  {
    label: "claim reject",
    method: "post",
    path: (id) => `/api/expense-claims/${id}/reject`,
    body: () => ({ review_notes: "Receipt unreadable" }),
    seed: (o) => claimIn(o, "submitted"),
  },
  {
    label: "claim mark paid",
    method: "post",
    path: (id) => `/api/expense-claims/${id}/mark-paid`,
    body: () => ({ payment_date: "2026-03-20" }),
    seed: (o) => claimIn(o, "approved"),
  },
  {
    label: "claim payroll reimbursement",
    method: "post",
    path: (id) => `/api/expense-claims/${id}/payroll-reimbursement`,
    body: () => ({ enabled: false }),
    seed: (o) => claimIn(o, "approved"),
  },
  {
    label: "claim item receipt",
    method: "get",
    path: (id, extra) => `/api/expense-claims/${id}/items/${extra}/receipt`,
    seed: claimWithReceipt,
  },
  // loadBill (bill-pay.routes)
  {
    label: "bill get",
    method: "get",
    path: (id) => `/api/bills/${id}`,
    seed: (o) => billIn(o, "pending"),
  },
  {
    label: "bill update",
    method: "patch",
    path: (id) => `/api/bills/${id}`,
    body: () => ({ notes: "Updated note" }),
    seed: (o) => billIn(o, "pending"),
  },
  {
    label: "bill submit",
    method: "post",
    path: (id) => `/api/bills/${id}/submit`,
    body: () => ({}),
    seed: (o) => billIn(o, "draft"),
  },
  {
    label: "bill approve",
    method: "post",
    path: (id) => `/api/bills/${id}/approve`,
    body: () => ({}),
    seed: (o) => billIn(o, "pending"),
  },
  {
    label: "bill reject",
    method: "post",
    path: (id) => `/api/bills/${id}/reject`,
    body: () => ({ reason: "Wrong vendor" }),
    seed: (o) => billIn(o, "pending"),
  },
  {
    label: "bill revise",
    method: "post",
    path: (id) => `/api/bills/${id}/revise`,
    body: () => ({ reason: "Correct the note", notes: "Revised" }),
    seed: (o) => billIn(o, "approved"),
  },
  {
    label: "bill void",
    method: "post",
    path: (id) => `/api/bills/${id}/void`,
    body: () => ({ reason: "Duplicate" }),
    seed: (o) => billIn(o, "approved"),
  },
  {
    label: "bill delete",
    method: "delete",
    path: (id) => `/api/bills/${id}`,
    seed: (o) => billIn(o, "pending"),
  },
  {
    label: "bill payment",
    method: "post",
    path: (id) => `/api/bills/${id}/payments`,
    body: () => ({ payment_date: "2026-03-20", amount: 100 }),
    seed: (o) => billIn(o, "approved"),
  },
  {
    label: "bill payment void",
    method: "post",
    path: (id, extra) => `/api/bills/${id}/payments/${extra}/void`,
    body: () => ({ reason: "Paid twice" }),
    seed: billWithPayment,
  },
  {
    label: "bill attachment upload",
    method: "post",
    path: (id) => `/api/bills/${id}/attachment`,
    body: () => ({ file: PDF, filename: "invoice.pdf" }),
    seed: (o) => billIn(o, "pending"),
  },
  {
    label: "bill attachment download",
    method: "get",
    path: (id) => `/api/bills/${id}/attachment`,
    seed: async (o) => {
      const seeded = await billIn(o, "pending");
      const up = await o.as.post(`/api/bills/${seeded.id}/attachment`, { file: PDF });
      expect(up.status, up.text).toBe(200);
      return seeded;
    },
  },
  // backupFor (backups.routes)
  {
    label: "backup get",
    method: "get",
    path: (id) => `/api/backups/${id}`,
    seed: backupFor,
  },
  {
    label: "backup download",
    method: "get",
    path: (id) => `/api/backups/${id}/download`,
    seed: backupFor,
  },
  {
    label: "backup restore preview",
    method: "post",
    path: (id) => `/api/backups/${id}/restore-preview`,
    body: () => ({ mode: "merge" }),
    seed: backupFor,
  },
  {
    label: "backup restore",
    method: "post",
    path: (id) => `/api/backups/${id}/restore`,
    body: () => ({ mode: "merge", confirmRestore: true }),
    seed: backupFor,
  },
  {
    label: "backup clone preview",
    method: "post",
    path: (id) => `/api/backups/${id}/clone-preview`,
    // The stranger names its own reachable company, so only the backup id can answer.
    body: ({ stranger }) => ({ targetCompanyId: stranger.company.id }),
    seed: backupFor,
  },
  {
    label: "backup clone",
    method: "post",
    path: (id) => `/api/backups/${id}/clone`,
    body: ({ stranger }) => ({
      targetCompanyId: stranger.company.id,
      confirmRestore: true,
      confirmTargetName: stranger.company.name,
    }),
    seed: backupFor,
    // Loading a backup into another company needs a fresh MFA step-up: the owner (no MFA) is
    // refused with that 403 after the backup resolved, never the generic 404.
    ownerOk: (status) => status === 403,
  },
  {
    label: "backup delete",
    method: "delete",
    path: (id) => `/api/backups/${id}`,
    seed: backupFor,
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

/** The owner's own call. Clone routes aim at a company the owner owns and that is empty. */
async function ownerCall(c: Call, owner: Tenant, ctx: Ctx, seeded: Seeded, target: Tenant) {
  const isClone = c.label.startsWith("backup clone");
  const body = isClone
    ? c.label === "backup clone preview"
      ? { targetCompanyId: target.company.id }
      : {
          targetCompanyId: target.company.id,
          confirmRestore: true,
          confirmTargetName: target.company.name,
        }
    : c.body?.(ctx);
  return owner.as[c.method](c.path(seeded.id, seeded.extra), body);
}

describe.each(["enforce", "report"])("T-181 batch 3 RBAC_ENFORCE=%s", (mode) => {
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
        // A second company the owner owns, as the clone target for the owner's own calls.
        const target = await h.createSecondTenant({ planId: "enterprise" });
        await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
          target.company.id,
          owner.user.id,
          "owner",
        ]);
        const ctx: Ctx = { owner, stranger };

        const seeded: Seeded[] = [];
        for (const c of CALLS) seeded.push(await c.seed(owner));

        for (const [i, c] of CALLS.entries()) {
          const row = seeded[i];
          const body = c.body?.(ctx);
          const missing = await stranger.as[c.method](c.path(randomUUID(), randomUUID()), body);
          expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
          expect(missing.body.code, `${c.label} missing code`).toBe("NOT_FOUND");
          expect(missing.body.message, `${c.label} missing message`).toBe("Not found");

          const foreign = await stranger.as[c.method](c.path(row.id, row.extra), body);
          expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
          expect(stripRequestId(foreign.body), c.label).toEqual(stripRequestId(missing.body));
          expect(foreign.text).not.toContain(row.id);
          expect(foreign.text).not.toContain(owner.company.id);
        }

        // The owner reaches every row the stranger could not touch.
        for (const [i, c] of CALLS.entries()) {
          const own = await ownerCall(c, owner, ctx, seeded[i], target);
          const ok = c.ownerOk ? c.ownerOk(own.status) : own.status < 300;
          expect(ok, `${c.label} owner: ${own.status} ${own.text}`).toBe(true);
          expect(own.body?.message, c.label).not.toBe("Not found");
        }
      });
    }
  );

  it("a member owner gets the generic 404 for a missing id and keeps its permission 403", async () => {
    process.env.RBAC_ENFORCE = mode;
    const owner = await h.createTenant({
      planId: "enterprise",
      companyColumns: { company_type: "client" },
    });
    const viewer = await h.createSecondTenant({ planId: "enterprise" });
    await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
      owner.company.id,
      viewer.user.id,
      "viewer",
    ]);
    const ctx: Ctx = { owner, stranger: viewer };
    for (const c of CALLS) {
      const missing = await owner.as[c.method](c.path(randomUUID(), randomUUID()), c.body?.(ctx));
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Not found");
    }

    // A real member without backups.manage still gets the 403, not the generic 404.
    const backup = await backupFor(owner);
    const denied = await viewer.as.get(`/api/backups/${backup.id}`);
    expect(denied.status, denied.text).toBe(403);
  });
});
