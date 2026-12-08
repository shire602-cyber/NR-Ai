/**
 * GET /api/firm/einvoicing/appointments: the firm's e-invoicing appointment tracker.
 *
 * Stages come from the same stored facts the Settings card reads: the chosen partner, the seller
 * identity, approver links (with their audit evidence), the client's own confirmation and the
 * partner's legal entity. The tracker never returns a TRN or TIN value, only booleans, and its
 * scope is the client portfolio's: firm owners see every firm client, staff the assigned ones, and
 * another tenant's company never appears.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const ROUTE = "/api/firm/einvoicing/appointments";
const TRN = "100123456700003";
const TIN = "1001234567";

const COMPLETE = {
  trn_vat_number: TRN,
  legal_name: "Pearl Trading L.L.C.",
  address_street: "Office 1204, Al Saqr Tower",
  address_city: "Dubai",
  address_country: "AE",
  emirate: "dubai",
  trade_licence_no: "CN-1234567",
};

async function nrClient(owner: Tenant, name: string, identity: Record<string, string> = {}) {
  const r = await owner.as.post("/api/firm/clients", { name });
  expect(r.status, r.text).toBe(201);
  const id = r.body.id as string;
  const cols = Object.entries(identity);
  if (cols.length) {
    await h.sql(
      `UPDATE companies SET ${cols.map(([k], i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`,
      [id, ...cols.map(([, v]) => v)]
    );
  }
  return id;
}

const settings = (companyId: string) => `/api/companies/${companyId}/einvoicing`;

async function choosePartner(owner: Tenant, companyId: string) {
  const r = await owner.as.put(`${settings(companyId)}/partner`, { partner: "acube" });
  expect(r.status, r.text).toBe(200);
}

async function build() {
  const owner = await h.createTenant({ name: "EINV owner", firmRole: "firm_owner" });
  const ids = {
    verified: await nrClient(owner, "EINV Verified LLC", COMPLETE),
    confirmed: await nrClient(owner, "EINV Confirmed LLC", COMPLETE),
    linkSent: await nrClient(owner, "EINV Link Sent LLC", COMPLETE),
    identityMissing: await nrClient(owner, "EINV Identity Missing LLC"),
    notStarted: await nrClient(owner, "EINV Not Started LLC", COMPLETE),
    approverDone: await nrClient(owner, "EINV Approver Done LLC", COMPLETE),
  };

  // verified: partner chosen, partner reports the legal entity active; e-invoicing package with counters.
  await choosePartner(owner, ids.verified);
  const { providerModule } = await import("../../server/services/einvoice/providers/registry");
  const environment = providerModule("acube")!.environment(process.env);
  await h.sql(
    `INSERT INTO einvoice_legal_entities (company_id, provider, environment, tin, status, legal_entity_id, activated_at)
     VALUES ($1, 'acube', $2, $3, 'active', 'le-verified', '2026-12-01T10:00:00Z')`,
    [ids.verified, environment, TIN]
  );
  await h.sql(`DELETE FROM subscriptions WHERE company_id = $1`, [ids.verified]);
  await h.sql(
    `INSERT INTO subscriptions (company_id, plan_id, plan_name, current_period_start, current_period_end)
     VALUES ($1, 'einvoice', 'E-invoicing', now() - interval '30 days', now() + interval '335 days')`,
    [ids.verified]
  );
  await h.sql(
    `INSERT INTO usage_counters (company_id, period, metric, count) VALUES
       ($1, 'einv-anchor', to_char(now() - interval '30 days', 'YYYY-MM-DD'), 1),
       ($1, 'einv-y0', 'documents', 7)`,
    [ids.verified]
  );

  // client_confirmed: the client's own confirmation (audited) after choosing the partner.
  await choosePartner(owner, ids.confirmed);
  const confirm = await owner.as.post(`${settings(ids.confirmed)}/partner/self-confirm`, {
    confirmed: true,
  });
  expect(confirm.status, confirm.text).toBe(200);

  // link_sent: an approver link is open.
  await choosePartner(owner, ids.linkSent);
  const link = await owner.as.post(`${settings(ids.linkSent)}/approver-links`, {});
  expect(link.status, link.text).toBe(201);

  // approver done: the approver ticked Done on the link.
  await choosePartner(owner, ids.approverDone);
  const doneLink = await owner.as.post(`${settings(ids.approverDone)}/approver-links`, {});
  expect(doneLink.status, doneLink.text).toBe(201);
  const done = await h.anon.post(
    `/api/portal/einvoicing-approve/${String(doneLink.body.url).split("/portal/einvoicing-approve/")[1]}/done`,
    {}
  );
  expect(done.status, done.text).toBe(200);

  // Activity for sizing: two issued invoices (a draft and an old one do not count) and one bill.
  await h.sql(
    `INSERT INTO invoices (company_id, number, customer_name, date, status) VALUES
       ($1, 'E-1', 'C', now() - interval '10 days', 'sent'),
       ($1, 'E-2', 'C', now() - interval '60 days', 'paid'),
       ($1, 'E-3', 'C', now() - interval '5 days', 'draft'),
       ($1, 'E-4', 'C', now() - interval '500 days', 'sent')`,
    [ids.verified]
  );
  await h.sql(
    `INSERT INTO vendor_bills (company_id, vendor_name, bill_date, total_amount, status) VALUES
       ($1, 'V', now() - interval '20 days', 100, 'pending'),
       ($1, 'V', now() - interval '20 days', 100, 'draft')`,
    [ids.verified]
  );

  // Staff (preparer) assigned to two of the clients only.
  const staff = await h.createTenant({ name: "EINV staff" });
  await h.sql("UPDATE users SET firm_role = 'preparer' WHERE id = $1", [staff.user.id]);
  for (const id of [ids.verified, ids.identityMissing]) {
    const r = await owner.as.post(`/api/firm/clients/${id}/assign-staff`, {
      staffUserId: staff.user.id,
      action: "assign",
    });
    expect(r.status, r.text).toBe(200);
  }

  // Another tenant's company that has partner, TRN and a link of its own.
  const other = await h.createTenant({
    name: "EINV other tenant",
    companyColumns: { ...COMPLETE, einvoice_partner: "acube" },
  });

  return { owner, staff, other, ids };
}

let cached: ReturnType<typeof build> | undefined;
const setup = () => (cached ??= build());

type Row = {
  companyId: string;
  name: string;
  stage: string;
  hasVatTrn: boolean;
  identityComplete: boolean;
  identityMissing: string[];
  partner: string | null;
  linkState: string;
  linkExpiresAt: string | null;
  clientConfirmedAt: string | null;
  partnerStatus: string | null;
  partnerVerifiedAt: string | null;
  invoices12m: number;
  bills12m: number;
  einvoiceDocsThisYear: number | null;
};

describe("GET /api/firm/einvoicing/appointments", () => {
  it("derives each stage and lists the rows in stage order", async () => {
    const s = await setup();
    const r = await s.owner.as.get(ROUTE);
    expect(r.status, r.text).toBe(200);
    const rows = r.body.rows as Row[];
    const byId = new Map(rows.map((row) => [row.companyId, row]));
    expect(byId.get(s.ids.notStarted)?.stage).toBe("not_started");
    expect(byId.get(s.ids.identityMissing)?.stage).toBe("identity_missing");
    expect(byId.get(s.ids.linkSent)?.stage).toBe("link_sent");
    expect(byId.get(s.ids.confirmed)?.stage).toBe("client_confirmed");
    expect(byId.get(s.ids.approverDone)?.stage).toBe("client_confirmed");
    expect(byId.get(s.ids.verified)?.stage).toBe("verified");
    expect(r.body.deadline).toBe("2027-03-31");

    const order = ["not_started", "identity_missing", "link_sent", "client_confirmed", "verified"];
    const stages = rows.map((row) => order.indexOf(row.stage));
    expect(stages).toEqual([...stages].sort((a, b) => a - b));
  });

  it("reports identity, partner, link, confirmation and verification details", async () => {
    const s = await setup();
    const rows = (await s.owner.as.get(ROUTE)).body.rows as Row[];
    const row = (id: string) => rows.find((x) => x.companyId === id)!;

    expect(row(s.ids.identityMissing)).toMatchObject({
      hasVatTrn: false,
      identityComplete: false,
      partner: null,
      linkState: "none",
    });
    expect(row(s.ids.identityMissing).identityMissing).toContain("tin");
    expect(row(s.ids.notStarted)).toMatchObject({
      hasVatTrn: true,
      identityComplete: true,
      identityMissing: [],
    });

    const linkSent = row(s.ids.linkSent);
    expect(linkSent).toMatchObject({ partner: "acube", linkState: "active" });
    expect(new Date(linkSent.linkExpiresAt!).getTime()).toBeGreaterThan(Date.now());

    expect(row(s.ids.confirmed).clientConfirmedAt).toBeTruthy();
    expect(row(s.ids.approverDone)).toMatchObject({ linkState: "done" });
    expect(row(s.ids.approverDone).clientConfirmedAt).toBeTruthy();

    const verified = row(s.ids.verified);
    expect(verified.partnerStatus).toBe("active");
    expect(verified.partnerVerifiedAt).toBe("2026-12-01T10:00:00.000Z");
  });

  it("counts 12-month activity and e-invoice documents without exposing allowance figures", async () => {
    const s = await setup();
    const r = await s.owner.as.get(ROUTE);
    const rows = r.body.rows as Row[];
    const verified = rows.find((x) => x.companyId === s.ids.verified)!;
    expect(verified.invoices12m).toBe(2);
    expect(verified.bills12m).toBe(1);
    expect(verified.einvoiceDocsThisYear).toBe(7);
    const other = rows.find((x) => x.companyId === s.ids.notStarted)!;
    expect(other).toMatchObject({ invoices12m: 0, bills12m: 0, einvoiceDocsThisYear: null });
    expect(r.text).not.toMatch(/allowance|remaining|perYear/i);
  });

  it("never returns a TRN or TIN value", async () => {
    const s = await setup();
    for (const who of [s.owner, s.staff]) {
      const r = await who.as.get(ROUTE);
      expect(r.status, r.text).toBe(200);
      expect(r.text).not.toContain(TRN);
      expect(r.text).not.toContain(TIN);
      expect(r.text).not.toContain("1001234567");
    }
  });

  it("scopes to the firm: staff see assigned clients only and another tenant never appears", async () => {
    const s = await setup();
    const ownerIds = ((await s.owner.as.get(ROUTE)).body.rows as Row[]).map((x) => x.companyId);
    expect(ownerIds.sort()).toEqual(Object.values(s.ids).sort());
    expect(ownerIds).not.toContain(s.other.company.id);

    const staffRes = await s.staff.as.get(ROUTE);
    expect(staffRes.status, staffRes.text).toBe(200);
    const staffIds = (staffRes.body.rows as Row[]).map((x) => x.companyId).sort();
    expect(staffIds).toEqual([s.ids.verified, s.ids.identityMissing].sort());
    expect(staffRes.text).not.toContain(s.other.company.id);
    expect(staffRes.text).not.toContain("EINV other tenant");

    // A customer user (no firm role) is refused, and nobody can write.
    const customer = await s.other.as.get(ROUTE);
    expect(customer.status).toBe(403);
    expect((await h.anon.get(ROUTE)).status).toBe(401);
    expect((await s.owner.as.post(ROUTE, {})).status).toBeGreaterThanOrEqual(400);
  });

  it("runs a fixed number of queries however many clients are listed", async () => {
    const s = await setup();
    const { pool } = await import("../../server/db");
    const { listEInvoiceAppointments } =
      await import("../../server/services/firm/einvoice-appointments.service");
    const all = Object.values(s.ids);
    const queries = async (ids: string[]) => {
      let n = 0;
      const original = pool.query.bind(pool);
      (pool as { query: unknown }).query = (...args: unknown[]) => {
        n += 1;
        return (original as (...a: unknown[]) => unknown)(...args);
      };
      try {
        await listEInvoiceAppointments(ids);
      } finally {
        (pool as { query: unknown }).query = original;
      }
      return n;
    };
    const small = await queries(all.slice(0, 1));
    const large = await queries(all);
    expect(small).toBeGreaterThan(0);
    expect(large).toBe(small);
    expect(large).toBeLessThanOrEqual(8);
  });
});
