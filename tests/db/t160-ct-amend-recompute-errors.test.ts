/**
 * T-160: the recompute of an amendment's new draft only tolerates expected domain failures.
 *  - DomainError: the amend is committed and the result carries recomputePending (route: 201).
 *  - Any other error is not swallowed: it propagates (route: 500), never reported as success.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "../../server/errors";
import { useHarness } from "./harness";

// Lets one test make the recompute of the new draft fail; setup recomputes use the real engine.
const failCompute = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("../../server/services/corporate-tax/engine", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../server/services/corporate-tax/engine")>();
  return {
    ...orig,
    computeReturnState: (...args: Parameters<typeof orig.computeReturnState>) => {
      if (failCompute.error) return Promise.reject(failCompute.error);
      return orig.computeReturnState(...args);
    },
  };
});

const h = useHarness();

afterEach(() => {
  failCompute.error = null;
  vi.restoreAllMocks();
});

async function filedReturn(name: string) {
  const t = await h.createTenant({ name });
  const reviewer = await h.createSecondTenant({ name: `${name}Reviewer` });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    t.company.id,
    reviewer.user.id,
    "accountant",
  ]);
  const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, {
    taxPeriodStart: "2025-01-01",
    taxPeriodEnd: "2025-12-31",
  });
  expect(created.status, created.text).toBe(201);
  const id = created.body.id as string;
  const base = `/api/corporate-tax/returns/${id}`;
  expect((await t.as.post(`${base}/transition`, { to: "computed" })).status).toBe(200);
  expect((await reviewer.as.post(`${base}/transition`, { to: "reviewed" })).status).toBe(200);
  const filed = await t.as.post(`${base}/transition`, { to: "filed", filingReference: "FTA-T160" });
  expect(filed.status, filed.text).toBe(200);
  return { t, id, base };
}

async function counts(companyId: string, id: string) {
  const rows = await h.sql<{ status: string; n: number }>(
    `SELECT status, count(*) OVER ()::int AS n FROM corporate_tax_returns
      WHERE company_id = $1 AND (id = $2 OR amends_return_id = $2) ORDER BY amendment_number`,
    [companyId, id]
  );
  return rows;
}

describe("[T-160] amendment recompute error handling", () => {
  it("a DomainError in the recompute still commits the amend and sets recomputePending", async () => {
    const { t, id, base } = await filedReturn("T160Domain");
    vi.spyOn(console, "error").mockImplementation(() => {});
    failCompute.error = new DomainError("PERIOD_LOCKED", 409);
    const res = await t.as.post(`${base}/amend`, { reason: "Corrected figures" });
    expect(res.status, res.text).toBe(201);
    expect(res.body.recomputePending).toBe(true);
    expect(res.body.amendment.status).toBe("draft");
    const rows = await counts(t.company.id, id);
    expect(rows.map((r) => r.status)).toEqual(["amended", "draft"]);
  });

  it("an unexpected error is not swallowed: the route answers 500 without recomputePending", async () => {
    const { t, id, base } = await filedReturn("T160Unexpected");
    vi.spyOn(console, "error").mockImplementation(() => {});
    failCompute.error = new Error("injected engine bug");
    const res = await t.as.post(`${base}/amend`, { reason: "Corrected figures" });
    expect(res.status, res.text).toBe(500);
    expect(res.body.recomputePending).toBeUndefined();
    // The amend itself was committed before the recompute (T-148), so the draft exists.
    const rows = await counts(t.company.id, id);
    expect(rows.map((r) => r.status)).toEqual(["amended", "draft"]);
  });
});
