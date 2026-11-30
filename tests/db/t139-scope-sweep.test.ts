/**
 * T-139: the remaining routes gated by requirePermission alone. requirePermission and the global
 * company policy let platform admins and every NR firm role through with no company check, so an
 * unassigned firm_admin (no company_users row, no firm_staff_assignments row) or a platform admin
 * with no membership could mint an API key, register a webhook, create debit notes and
 * prepayments, run migration imports, change approval rules and expense policies, and set the
 * plan choice of a company that is not theirs. Each of these now answers 404 (identical to a
 * missing company) and changes nothing; members and assigned firm staff are unaffected.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

type Method = "get" | "post" | "put" | "patch" | "delete";
type Call = { label: string; method: Method; path: string; body?: unknown };

/** Tables a denied caller must leave untouched (all carry company_id). */
const TABLES = [
  "api_keys",
  "webhook_endpoints",
  "journal_entries",
  "vendor_debit_notes",
  "vendor_prepayments",
  "vendor_bills",
  "import_jobs",
  "migration_batches",
  "approval_rules",
  "approval_settings",
  "expense_claim_settings",
  "expense_category_policies",
  "subscriptions",
  "billing_credits",
  "billing_documents",
];

async function snapshot(companyId: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of TABLES) {
    const rows = await h.sql<{ j: string }>(
      `SELECT to_jsonb(x)::text AS j FROM ${t} x WHERE x.company_id = $1 ORDER BY 1`,
      [companyId]
    );
    out[t] = rows.map((r) => r.j);
  }
  return out;
}

function send(user: Tenant, c: Call) {
  return c.method === "get" || c.method === "delete"
    ? user.as[c.method](c.path)
    : user.as[c.method](c.path, c.body);
}

describe("T-139 requirePermission-only routes are scoped to the caller's company access", () => {
  it("404s an unassigned firm_admin and a platform admin with no DB change; members and assigned staff pass", async () => {
    const today = dubaiToday();
    const owner = await h.createTenant({ name: "T139Owner", firmRole: "firm_owner" });
    const created = await owner.as.post("/api/firm/clients", { name: "T139 Client LLC" });
    expect(created.status, created.text).toBe(201);
    const clientId = created.body.id as string;
    const co = `/api/companies/${clientId}`;

    const unassigned = await h.createTenant({ name: "T139Fa", firmRole: "firm_admin" });
    const platformAdmin = await h.createTenant({ name: "T139Pa", isAdmin: true });
    const member = await h.createTenant({ name: "T139Member" });
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'admin')", [
      clientId,
      member.user.id,
    ]);
    const assigned = await h.createTenant({ name: "T139Fa2", firmRole: "firm_admin" });
    const assign = await owner.as.post(`/api/firm/clients/${clientId}/assign-staff`, {
      staffUserId: assigned.user.id,
      action: "assign",
    });
    expect(assign.status, assign.text).toBe(200);
    // The assigned firm_admin must reach the company through the firm-scope branch, not a membership.
    await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
      clientId,
      assigned.user.id,
    ]);
    for (const u of [unassigned, platformAdmin]) {
      const rows = await h.sql(
        "SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2",
        [clientId, u.user.id]
      );
      expect(rows, "attacker has no membership").toHaveLength(0);
      const asg = await h.sql(
        "SELECT 1 FROM firm_staff_assignments WHERE company_id = $1 AND user_id = $2",
        [clientId, u.user.id]
      );
      expect(asg, "attacker has no firm_staff_assignments row").toHaveLength(0);
    }
    await h.sql("UPDATE subscriptions SET plan_id = 'enterprise' WHERE company_id = $1", [
      clientId,
    ]);

    // Load a chart of accounts so bills and debit notes can post.
    const coa = await owner.as.post(`${co}/onboarding/coa-template`, { templateId: "general" });
    expect(coa.status, coa.text).toBe(200);

    // ---- Fixtures created by the admin member ----
    const mkBill = async (as: Tenant) => {
      const b = await as.as.post(`${co}/bills`, {
        vendor_name: "T139 Supplier LLC",
        bill_number: `B-${randomUUID().slice(0, 8)}`,
        bill_date: today,
        due_date: "2027-12-31",
        line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: 0 }],
      });
      expect(b.status, b.text).toBe(200);
      const a = await as.as.post(`/api/bills/${b.body.id}/approve`, {});
      expect(a.status, a.text).toBe(200);
      return b.body.id as string;
    };
    const mkNote = async (as: Tenant, billId: string) => {
      const dn = await as.as.post(`${co}/debit-notes`, {
        bill_id: billId,
        note_date: today,
        reason: "T139 credit",
        lines: [{ description: "Discount", amount: 100, vat_rate: 0 }],
      });
      expect(dn.status, dn.text).toBe(201);
      return dn.body.id as string;
    };
    const mkPrepayment = async (as: Tenant) => {
      const p = await as.as.post(`${co}/vendor-prepayments`, {
        vendor_name: "T139 Supplier LLC",
        payment_date: today,
        amount: 50,
      });
      expect(p.status, p.text).toBe(201);
      return p.body.id as string;
    };

    const billId = await mkBill(member);
    const noteId = await mkNote(member, billId);
    const prepaymentId = await mkPrepayment(member);
    const job = await member.as.post(`${co}/imports/preview`, {
      kind: "customers",
      sourceSystem: "generic",
      csv: "Name\nT139 Customer\n",
    });
    expect(job.status, job.text).toBe(201);
    const jobId = job.body.id as string;
    const batch = await member.as.post(`${co}/migrations`, {
      scope: "opening_balances",
      sourceName: "generic",
      cutOverDate: today,
      estimatedHours: 1,
    });
    expect(batch.status, batch.text).toBe(201);
    const batchId = batch.body.id as string;
    const rule = await member.as.post(`${co}/approval-rules`, {
      name: "T139 rule",
      document_type: "bill",
      min_amount: 100,
    });
    expect(rule.status, rule.text).toBe(201);
    const ruleId = rule.body.id as string;
    const pol = await member.as.post(`${co}/expense-claims/policies`, {
      category: "T139 Travel",
      receipt_required: true,
    });
    expect(pol.status, pol.text).toBe(201);
    const policyId = pol.body.id as string;

    const DENIED: Call[] = [
      { label: "api-keys list", method: "get", path: `${co}/api-keys` },
      {
        label: "api-keys create",
        method: "post",
        path: `${co}/api-keys`,
        body: { name: "stolen", scopes: ["read:invoices"] },
      },
      { label: "webhooks list", method: "get", path: `${co}/webhooks` },
      {
        label: "webhooks create",
        method: "post",
        path: `${co}/webhooks`,
        body: { url: "https://93.184.215.14/t139", events: ["invoice.issued"] },
      },
      {
        label: "payment-batch csv",
        method: "post",
        path: `${co}/bills/payment-batch`,
        body: { bill_ids: [billId] },
      },
      {
        label: "debit-note create",
        method: "post",
        path: `${co}/debit-notes`,
        body: {
          bill_id: billId,
          note_date: today,
          reason: "x",
          lines: [{ description: "x", amount: 10, vat_rate: 0 }],
        },
      },
      {
        label: "debit-note apply",
        method: "post",
        path: `${co}/debit-notes/${noteId}/apply`,
        body: { bill_id: billId, amount: 10 },
      },
      {
        label: "debit-note void",
        method: "post",
        path: `${co}/debit-notes/${noteId}/void`,
        body: { reason: "x" },
      },
      {
        label: "prepayment create",
        method: "post",
        path: `${co}/vendor-prepayments`,
        body: { vendor_name: "x", payment_date: today, amount: 10 },
      },
      {
        label: "prepayment apply",
        method: "post",
        path: `${co}/vendor-prepayments/${prepaymentId}/apply`,
        body: { bill_id: billId, amount: 10 },
      },
      { label: "imports list", method: "get", path: `${co}/imports` },
      { label: "imports get", method: "get", path: `${co}/imports/${jobId}` },
      { label: "imports template", method: "get", path: `${co}/imports/templates/customers` },
      {
        label: "imports coa export",
        method: "get",
        path: `${co}/imports/chart-of-accounts/export`,
      },
      {
        label: "imports preview",
        method: "post",
        path: `${co}/imports/preview`,
        body: { kind: "customers", sourceSystem: "generic", csv: "Name\nEvil\n" },
      },
      { label: "imports validate", method: "post", path: `${co}/imports/${jobId}/validate` },
      { label: "imports commit", method: "post", path: `${co}/imports/${jobId}/commit` },
      { label: "migrations list", method: "get", path: `${co}/migrations` },
      {
        label: "migrations create",
        method: "post",
        path: `${co}/migrations`,
        body: {
          scope: "opening_balances",
          sourceName: "generic",
          cutOverDate: today,
          estimatedHours: 1,
        },
      },
      { label: "migrations approve", method: "post", path: `${co}/migrations/${batchId}/approve` },
      { label: "migration templates list", method: "get", path: `${co}/migration-templates` },
      {
        label: "approval-rule create",
        method: "post",
        path: `${co}/approval-rules`,
        body: { name: "evil", document_type: "bill", min_amount: 1 },
      },
      { label: "approval-rule delete", method: "delete", path: `${co}/approval-rules/${ruleId}` },
      {
        label: "approval-settings",
        method: "put",
        path: `${co}/approval-settings`,
        body: { allow_single_member_self_approval: true },
      },
      {
        label: "expense settings",
        method: "put",
        path: `${co}/expense-claims/settings`,
        body: { mileage_rate: 9 },
      },
      {
        label: "expense policy create",
        method: "post",
        path: `${co}/expense-claims/policies`,
        body: { category: "Evil", receipt_required: false },
      },
      {
        label: "expense policy delete",
        method: "delete",
        path: `${co}/expense-claims/policies/${policyId}`,
      },
      { label: "bank connect (retired)", method: "post", path: `${co}/bank-connections/connect` },
      { label: "bank callback (retired)", method: "post", path: `${co}/bank-connections/callback` },
      { label: "billing documents", method: "get", path: `${co}/billing/documents` },
      { label: "billing credits", method: "get", path: `${co}/billing/credits` },
      {
        label: "billing chosen-plan",
        method: "put",
        path: `${co}/billing/chosen-plan`,
        body: { planId: "starter", billingCycle: "monthly" },
      },
      {
        label: "billing activation-request",
        method: "post",
        path: `${co}/billing/activation-request`,
        body: {},
      },
      {
        label: "billing change-plan",
        method: "post",
        path: `${co}/billing/change-plan`,
        body: { planId: "starter" },
      },
      { label: "report-delivery channels", method: "get", path: `${co}/report-delivery/channels` },
    ];

    // ---- Denied callers: 404, nothing written ----
    const before = await snapshot(clientId);
    for (const [label, user] of [
      ["unassigned firm_admin", unassigned],
      ["platform admin without membership", platformAdmin],
    ] as const) {
      const leaked: string[] = [];
      for (const c of DENIED) {
        const r = await send(user, c);
        if (r.status !== 404 || r.text.includes(clientId)) leaked.push(`${c.label} -> ${r.status}`);
      }
      expect(leaked, `${label}: routes that did not answer 404`).toEqual([]);
      expect(await snapshot(clientId), `${label} changed no rows`).toEqual(before);
    }

    // A missing company answers exactly like a foreign one.
    for (const c of DENIED) {
      const foreign = await send(unassigned, c);
      const missing = await send(unassigned, {
        ...c,
        path: c.path.replace(clientId, randomUUID()),
      });
      expect(missing.status, c.label).toBe(404);
      expect({ ...missing.body, requestId: undefined }, c.label).toEqual({
        ...foreign.body,
        requestId: undefined,
      });
    }

    // ---- Allowed callers still succeed ----
    for (const [label, user] of [
      ["admin member", member],
      ["assigned firm_admin", assigned],
    ] as const) {
      const ok = async (c: Call, status: number | number[]) => {
        const r = await send(user, c);
        const want = Array.isArray(status) ? status : [status];
        expect(want, `${label} ${c.label}: ${r.status} ${r.text.slice(0, 200)}`).toContain(
          r.status
        );
        return r;
      };
      await ok(DENIED[0], 200);
      await ok(DENIED[1], 201);
      await ok(DENIED[2], 200);
      await ok(DENIED[3], 201);
      const bill = await mkBill(user);
      await ok(
        {
          label: "payment-batch csv",
          method: "post",
          path: `${co}/bills/payment-batch`,
          body: { bill_ids: [bill] },
        },
        200
      );
      const applyNote = await mkNote(user, bill);
      await ok(
        {
          label: "debit-note apply",
          method: "post",
          path: `${co}/debit-notes/${applyNote}/apply`,
          body: { bill_id: bill, amount: 10 },
        },
        200
      );
      const voidNote = await mkNote(user, bill);
      await ok(
        {
          label: "debit-note void",
          method: "post",
          path: `${co}/debit-notes/${voidNote}/void`,
          body: { reason: "T139" },
        },
        200
      );
      const prep = await mkPrepayment(user);
      await ok(
        {
          label: "prepayment apply",
          method: "post",
          path: `${co}/vendor-prepayments/${prep}/apply`,
          body: { bill_id: bill, amount: 10 },
        },
        200
      );
      await ok(DENIED[10], 200); // imports list
      await ok(DENIED[11], 200); // imports get
      await ok(DENIED[12], 200); // imports template
      await ok(DENIED[13], 200); // imports coa export
      const pv = await ok(DENIED[14], 201);
      await ok(
        { label: "imports validate", method: "post", path: `${co}/imports/${pv.body.id}/validate` },
        200
      );
      await ok(DENIED[17], 200); // migrations list
      await ok(DENIED[18], 201); // migrations create
      // approve is owner-only inside the service and a fresh batch is not draft: past the guard.
      const ap = await send(user, DENIED[19]);
      expect(ap.status, `${label} migrations approve`).not.toBe(404);
      await ok(DENIED[20], 200);
      const nr = await ok(DENIED[21], 201);
      await ok(
        {
          label: "approval-rule delete",
          method: "delete",
          path: `${co}/approval-rules/${nr.body.id}`,
        },
        200
      );
      await ok(DENIED[23], 200);
      await ok(DENIED[24], 200);
      const np = await ok(DENIED[25], 201);
      await ok(
        {
          label: "expense policy delete",
          method: "delete",
          path: `${co}/expense-claims/policies/${np.body.id}`,
        },
        200
      );
      for (const i of [27, 28]) {
        const r = await send(user, DENIED[i]);
        expect(r.status, `${label} ${DENIED[i].label}`).not.toBe(404);
      }
      // billing.manage is owner-only for members: an admin member is refused 403 by the role check
      // (past the scope guard), so these only assert the guard lets the caller through.
      for (const i of [29, 30, 31, 32, 33]) {
        const r = await send(user, DENIED[i]);
        expect(r.status, `${label} ${DENIED[i].label}`).not.toBe(404);
      }
      await ok(DENIED[34], 200); // report-delivery channels
    }

    // A member who is an owner reaches the billing reads.
    const billingOwner = await h.createTenant({ name: "T139BillingOwner" });
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [
      clientId,
      billingOwner.user.id,
    ]);
    for (const i of [29, 30]) {
      const r = await send(billingOwner, DENIED[i]);
      expect(r.status, `owner ${DENIED[i].label}: ${r.text.slice(0, 200)}`).toBe(200);
    }

    // The role check still runs after the guard: a viewer member is refused (403), not 404.
    const viewer = await h.createTenant({ name: "T139Viewer" });
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')", [
      clientId,
      viewer.user.id,
    ]);
    const viewerKey = await viewer.as.post(`${co}/api-keys`, {
      name: "v",
      scopes: ["read:invoices"],
    });
    expect(viewerKey.status, viewerKey.text).toBe(403);
  });
});
