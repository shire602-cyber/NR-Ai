/**
 * A1: a failure in the E-invoicing package's metering never costs an inbound document. The claim
 * runs in a savepoint; on any error the document is still stored and marked unmetered.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";
import { PINT_AE_FIXTURES, fixtureCompany, type PintAeFixture } from "../fixtures/pint-ae/fixtures";

const h = useHarness();
const flags = vi.hoisted(() => ({ fail: false }));

// The metering reads the company entitlement first; making that read fail injects a metering error.
vi.mock("../../server/middleware/featureGate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/middleware/featureGate")>();
  return {
    ...actual,
    companyEntitlement: (...args: Parameters<typeof actual.companyEntitlement>) =>
      flags.fail
        ? Promise.reject(new Error("injected metering failure"))
        : actual.companyEntitlement(...args),
  };
});

beforeEach(() => vi.stubEnv("BILLING_ENFORCEMENT", "true"));
afterEach(() => {
  vi.unstubAllEnvs();
  flags.fail = false;
});

it("stores the inbound document and marks it unmetered when metering throws", async () => {
  const buyerTrn = "100555666700003";
  const t = await h.createTenant({
    planId: "einvoice",
    companyColumns: { trn_vat_number: buyerTrn },
  });
  const fixture = PINT_AE_FIXTURES[0] as PintAeFixture;
  const { generateEInvoiceXML } = await import("../../server/services/einvoice.service");
  const { processInboundEInvoice } = await import("../../server/services/einvoice/inbound");
  const { xml } = generateEInvoiceXML(
    { ...fixture.invoice, number: "A1-IN-FAIL-1" },
    fixture.lines,
    fixtureCompany,
    { ...fixture.customer, trn: buyerTrn, endpointId: buyerTrn.slice(0, 10) },
    fixture.opts
  );
  flags.fail = true;
  await processInboundEInvoice({
    company: { id: t.company.id, trnVatNumber: buyerTrn },
    xml,
  }).catch(() => undefined);
  const rows = await h.sql<{ id: string }>(
    `SELECT id FROM einvoice_inbound_documents WHERE company_id = $1 AND document_number = 'A1-IN-FAIL-1'`,
    [t.company.id]
  );
  expect(rows).toHaveLength(1);
  const marks = await h.sql(
    `SELECT 1 FROM usage_counters WHERE company_id = $1 AND period = 'einv-doc' AND metric = $2`,
    [t.company.id, `unmetered:${rows[0].id}`]
  );
  expect(marks).toHaveLength(1);
  const counted = await h.sql(
    `SELECT 1 FROM usage_counters WHERE company_id = $1 AND metric = 'documents'`,
    [t.company.id]
  );
  expect(counted).toHaveLength(0);

  // Reconcile: an NR admin claims the unmetered document once metering works again.
  flags.fail = false;
  const admin = await h.createTenant({ isAdmin: true });
  const url = `/api/admin/companies/${t.company.id}/einvoice-cap/reconcile`;
  expect([401, 403]).toContain((await t.as.post(url, {})).status);
  const first = await admin.as.post(url, {});
  expect(first.status, first.text).toBe(200);
  expect(first.body).toMatchObject({ reconciled: 1, remaining: 0 });
  const after = await h.sql(
    `SELECT 1 FROM usage_counters WHERE company_id = $1 AND period = 'einv-doc' AND metric = $2`,
    [t.company.id, `unmetered:${rows[0].id}`]
  );
  expect(after).toHaveLength(0);
  const counted2 = await h.sql<{ count: number }>(
    `SELECT count FROM usage_counters WHERE company_id = $1 AND metric = 'documents'`,
    [t.company.id]
  );
  expect(Number(counted2[0].count)).toBe(1);
  // Idempotent: nothing left to claim, nothing counted twice.
  const second = await admin.as.post(url, {});
  expect(second.body).toMatchObject({ reconciled: 0, remaining: 0 });
});
