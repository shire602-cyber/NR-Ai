/**
 * T-160: the recompute of an amendment's new draft only tolerates expected domain failures.
 *  - DomainError: the amend is committed and the result carries recomputePending (route: 201).
 *  - Any other error is reported to error reporting (captureException) and logged with its stack,
 *    and the committed amend still answers 201 with recomputePending (a retry would get 409).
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

const reported = vi.hoisted(() => vi.fn());
vi.mock("../../server/services/monitoring", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../server/services/monitoring")>();
  return { ...orig, captureException: reported };
});

// Lets one test make an in-transaction audit insert (a pre-commit step of the amend) fail.
const failAudit = vi.hoisted(() => ({ action: null as string | null }));
vi.mock("../../server/services/audit.service", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../server/services/audit.service")>();
  return {
    ...orig,
    recordAudit: (...args: Parameters<typeof orig.recordAudit>) => {
      const params = args[0] as { action?: string };
      if (failAudit.action && params.action === failAudit.action) {
        return Promise.reject(new Error("injected audit failure"));
      }
      return orig.recordAudit(...args);
    },
  };
});

const h = useHarness();

afterEach(() => {
  failCompute.error = null;
  failAudit.action = null;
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
    reported.mockClear();
    failCompute.error = new DomainError("PERIOD_LOCKED", 409);
    const res = await t.as.post(`${base}/amend`, { reason: "Corrected figures" });
    expect(res.status, res.text).toBe(201);
    expect(res.body.recomputePending).toBe(true);
    expect(res.body.amendment.status).toBe("draft");
    // Expected domain failure: logged only, not sent to error reporting.
    expect(reported).not.toHaveBeenCalled();
    const rows = await counts(t.company.id, id);
    expect(rows.map((r) => r.status)).toEqual(["amended", "draft"]);
  });

  it("an unexpected error is reported at error level, and the committed amend still answers 201", async () => {
    const { t, id, base } = await filedReturn("T160Unexpected");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error("injected engine bug");
    failCompute.error = boom;
    reported.mockClear();
    const res = await t.as.post(`${base}/amend`, { reason: "Corrected figures" });
    expect(res.status, res.text).toBe(201);
    expect(res.body.recomputePending).toBe(true);
    // Not swallowed: the error object (with its stack) reaches the error reporter and the log.
    expect(reported).toHaveBeenCalledWith(boom, expect.anything());
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("amendment recompute failed"),
      expect.anything(),
      boom
    );
    const rows = await counts(t.company.id, id);
    expect(rows.map((r) => r.status)).toEqual(["amended", "draft"]);
    expect(consoleError).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ amendmentId: res.body.amendment.id, companyId: t.company.id }),
      boom
    );

    // Once the fault clears, the pending draft recomputes through the normal transition.
    failCompute.error = null;
    const done = await t.as.post(`/api/corporate-tax/returns/${res.body.amendment.id}/transition`, {
      to: "computed",
    });
    expect(done.status, done.text).toBe(200);
    const [draft] = await h.sql<{ status: string; computed_at: string | null }>(
      `SELECT status, computed_at FROM corporate_tax_returns WHERE id = $1`,
      [res.body.amendment.id]
    );
    expect(draft.status).toBe("computed");
    expect(draft.computed_at).not.toBeNull();
  });

  it("a failure before the amend commits still errors and leaves the original filed", async () => {
    const { t, id, base } = await filedReturn("T160PreCommit");
    vi.spyOn(console, "error").mockImplementation(() => {});
    failAudit.action = "corporate_tax_return.created_amendment";
    reported.mockClear();
    const res = await t.as.post(`${base}/amend`, { reason: "Corrected figures" });
    expect(res.status, res.text).toBeGreaterThanOrEqual(500);
    expect(res.body.recomputePending).toBeUndefined();
    const rows = await counts(t.company.id, id);
    expect(rows.map((r) => r.status)).toEqual(["filed"]);
  });
});
