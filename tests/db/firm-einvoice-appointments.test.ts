/**
 * GET /api/firm/einvoicing/appointments: the firm's e-invoicing appointment tracker.
 *
 * Each client's state comes only from `firmEInvoicingStates`, the rule the firm console column
 * uses: "connected" needs the company's provider configured for the environment AND an active
 * legal entity for the current taxpayer. The tracker never returns a TRN or TIN value, only
 * booleans, and its scope is the client portfolio's: firm owners see every firm client, staff the
 * assigned ones, and another tenant's company never appears. MFA is gated like the console.
 */
import { afterAll, describe, expect, it } from "vitest";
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

const credentialVars: string[] = [];
afterAll(() => {
  for (const name of credentialVars) delete process.env[name];
});

/** Configure the partner's company credentials for the deployment (what "configured" means). */
async function configureProvider(companyId: string, environment: string) {
  const { companyCredentialVariable, sealCompanyCredentials } =
    await import("../../server/services/einvoice/providers/company-credentials");
  const { randomUUID } = await import("node:crypto");
  const context = { companyId, provider: "acube", environment } as Parameters<
    typeof companyCredentialVariable
  >[0];
  const name = companyCredentialVariable(context);
  process.env[name] = sealCompanyCredentials(context, {
    email: "sandbox@example.test",
    password: randomUUID(),
  });
  credentialVars.push(name);
}

async function activeEntity(companyId: string, environment: string, entityId: string) {
  await h.sql(
    `INSERT INTO einvoice_legal_entities (company_id, provider, environment, tin, status, legal_entity_id, activated_at)
     VALUES ($1, 'acube', $2, $3, 'active', $4, '2026-12-01T10:00:00Z')`,
    [companyId, environment, TIN, entityId]
  );
}

async function build() {
  const owner = await h.createTenant({ name: "EINV owner", firmRole: "firm_owner" });
  const ids = {
    connected: await nrClient(owner, "EINV Connected LLC", COMPLETE),
    // An active legal entity but no provider configured for the deployment: never connected.
    noProvider: await nrClient(owner, "EINV No Provider LLC", COMPLETE),
    selfConfirmed: await nrClient(owner, "EINV Self Confirmed LLC", COMPLETE),
    awaiting: await nrClient(owner, "EINV Awaiting LLC", COMPLETE),
    approverDone: await nrClient(owner, "EINV Approver Done LLC", COMPLETE),
    identityMissing: await nrClient(owner, "EINV Identity Missing LLC"),
    notChosen: await nrClient(owner, "EINV Not Chosen LLC", COMPLETE),
    appointPartner: await nrClient(owner, "EINV Appoint Partner LLC", COMPLETE),
  };

  const { providerModule } = await import("../../server/services/einvoice/providers/registry");
  const environment = providerModule("acube")!.environment(process.env);

  // connected: partner chosen, provider configured, partner reports the legal entity active;
  // e-invoicing package with counters.
  await choosePartner(owner, ids.connected);
  await configureProvider(ids.connected, environment);
  await activeEntity(ids.connected, environment, "le-connected");
  await h.sql(`DELETE FROM subscriptions WHERE company_id = $1`, [ids.connected]);
  await h.sql(
    `INSERT INTO subscriptions (company_id, plan_id, plan_name, current_period_start, current_period_end)
     VALUES ($1, 'einvoice', 'E-invoicing', now() - interval '30 days', now() + interval '335 days')`,
    [ids.connected]
  );
  await h.sql(
    `INSERT INTO usage_counters (company_id, period, metric, count) VALUES
       ($1, 'einv-anchor', to_char(now() - interval '30 days', 'YYYY-MM-DD'), 1),
       ($1, 'einv-y0', 'documents', 7)`,
    [ids.connected]
  );

  // Active entity without a configured provider.
  await choosePartner(owner, ids.noProvider);
  await activeEntity(ids.noProvider, environment, "le-no-provider");

  // self_confirmed: the client's own confirmation (audited) after choosing the partner.
  await choosePartner(owner, ids.selfConfirmed);
  const confirm = await owner.as.post(`${settings(ids.selfConfirmed)}/partner/self-confirm`, {
    confirmed: true,
  });
  expect(confirm.status, confirm.text).toBe(200);

  // awaiting_approval: an approver link is open.
  await choosePartner(owner, ids.awaiting);
  const link = await owner.as.post(`${settings(ids.awaiting)}/approver-links`, {});
  expect(link.status, link.text).toBe(201);

  // approver_done: the approver ticked Done on the link.
  await choosePartner(owner, ids.approverDone);
  const doneLink = await owner.as.post(`${settings(ids.approverDone)}/approver-links`, {});
  expect(doneLink.status, doneLink.text).toBe(201);
  const done = await h.anon.post(
    `/api/portal/einvoicing-approve/${String(doneLink.body.url).split("/portal/einvoicing-approve/")[1]}/done`,
    {}
  );
  expect(done.status, done.text).toBe(200);

  // appoint_partner: partner chosen, nothing else yet.
  await choosePartner(owner, ids.appointPartner);

  // Activity for sizing: two issued invoices (a draft and an old one do not count) and one bill.
  await h.sql(
    `INSERT INTO invoices (company_id, number, customer_name, date, status) VALUES
       ($1, 'E-1', 'C', now() - interval '10 days', 'sent'),
       ($1, 'E-2', 'C', now() - interval '60 days', 'paid'),
       ($1, 'E-3', 'C', now() - interval '5 days', 'draft'),
       ($1, 'E-4', 'C', now() - interval '500 days', 'sent')`,
    [ids.connected]
  );
  await h.sql(
    `INSERT INTO vendor_bills (company_id, vendor_name, bill_date, total_amount, status) VALUES
       ($1, 'V', now() - interval '20 days', 100, 'pending'),
       ($1, 'V', now() - interval '20 days', 100, 'draft')`,
    [ids.connected]
  );

  // Staff (preparer) assigned to two of the clients only.
  const staff = await h.createTenant({ name: "EINV staff" });
  await h.sql("UPDATE users SET firm_role = 'preparer' WHERE id = $1", [staff.user.id]);
  for (const id of [ids.connected, ids.identityMissing]) {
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
  state: string;
  hasVatTrn: boolean;
  identityMissingCount: number;
  partner: string | null;
  invoices12m: number;
  bills12m: number;
  einvoiceDocsThisYear: number | null;
};

describe("GET /api/firm/einvoicing/appointments", () => {
  it("takes each state from firmEInvoicingStates and lists the rows in state order", async () => {
    const s = await setup();
    const r = await s.owner.as.get(ROUTE);
    expect(r.status, r.text).toBe(200);
    const rows = r.body.rows as Row[];
    const byId = new Map(rows.map((row) => [row.companyId, row]));
    expect(byId.get(s.ids.connected)?.state).toBe("connected");
    expect(byId.get(s.ids.selfConfirmed)?.state).toBe("self_confirmed");
    expect(byId.get(s.ids.approverDone)?.state).toBe("approver_done");
    expect(byId.get(s.ids.awaiting)?.state).toBe("awaiting_approval");
    expect(byId.get(s.ids.appointPartner)?.state).toBe("appoint_partner");
    expect(byId.get(s.ids.notChosen)?.state).toBe("partner_not_chosen");
    expect(byId.get(s.ids.identityMissing)?.state).toBe("identity_missing");
    expect(r.body.deadline).toBe("2027-03-31");

    // The rows agree with the console's shared rule, client by client.
    const { firmEInvoicingStates } = await import("../../server/services/einvoice/identity");
    const shared = await firmEInvoicingStates(Object.values(s.ids));
    for (const row of rows) expect(row.state).toBe(shared.get(row.companyId)?.state);

    const order = [
      "identity_missing",
      "partner_not_chosen",
      "appoint_partner",
      "awaiting_approval",
      "approver_done",
      "self_confirmed",
      "connected",
    ];
    const positions = rows.map((row) => order.indexOf(row.state));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("does not show an active legal entity as connected when no provider is configured", async () => {
    const s = await setup();
    const rows = (await s.owner.as.get(ROUTE)).body.rows as Row[];
    const row = rows.find((x) => x.companyId === s.ids.noProvider)!;
    expect(row.state).not.toBe("connected");
    expect(row.state).toBe("appoint_partner");
    // Same client in the entity table is active, so only the missing configuration explains it.
    const entities = await h.sql(
      `SELECT status FROM einvoice_legal_entities WHERE company_id = $1`,
      [s.ids.noProvider]
    );
    expect(entities[0].status).toBe("active");
  });

  it("reports identity and partner details", async () => {
    const s = await setup();
    const rows = (await s.owner.as.get(ROUTE)).body.rows as Row[];
    const row = (id: string) => rows.find((x) => x.companyId === id)!;
    expect(row(s.ids.identityMissing)).toMatchObject({ hasVatTrn: false, partner: null });
    expect(row(s.ids.identityMissing).identityMissingCount).toBeGreaterThan(0);
    expect(row(s.ids.notChosen)).toMatchObject({
      hasVatTrn: true,
      identityMissingCount: 0,
      partner: null,
    });
    expect(row(s.ids.awaiting)).toMatchObject({ partner: "acube" });
  });

  it("counts 12-month activity and e-invoice documents without exposing allowance figures", async () => {
    const s = await setup();
    const r = await s.owner.as.get(ROUTE);
    const rows = r.body.rows as Row[];
    const connected = rows.find((x) => x.companyId === s.ids.connected)!;
    expect(connected.invoices12m).toBe(2);
    expect(connected.bills12m).toBe(1);
    expect(connected.einvoiceDocsThisYear).toBe(7);
    const other = rows.find((x) => x.companyId === s.ids.notChosen)!;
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
    expect(staffIds).toEqual([s.ids.connected, s.ids.identityMissing].sort());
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
    // Companies, the shared state rule (providers, entities, links, evidence) and the counts.
    expect(large).toBeLessThanOrEqual(12);
  });
});
