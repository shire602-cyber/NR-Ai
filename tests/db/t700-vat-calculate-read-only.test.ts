/**
 * T-700: GET /api/vat/autopilot/calculate is a read-only preview. Saving the snapshot to
 * vat_return_periods is POST, which needs the tax permission (POLICY_RULES).
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const body = { periodStart: "2026-07-01", periodEnd: "2026-09-30", frequency: "quarterly" };
const query = new URLSearchParams(body).toString();

const periodRows = (companyId: string) =>
  h.sql("SELECT id FROM vat_return_periods WHERE company_id = $1", [companyId]);

describe("T-700 VAT calculate GET is read-only", () => {
  it("GET never writes vat_return_periods, even for a member without the tax permission", async () => {
    const t = await h.createTenant({ role: "bookkeeper" });
    const url = `/api/vat/autopilot/calculate/${t.company.id}`;
    const calc = await t.as.get(`${url}?${query}`);
    expect(calc.status, calc.text).toBe(200);
    expect(calc.body.periodId).toBeNull();
    expect(calc.body.snapshotSaved).toBe(false);
    // The legacy persist flag cannot turn the read into a write.
    const legacy = await t.as.get(`${url}?${query}&persist=true`);
    expect(legacy.status, legacy.text).toBe(200);
    expect(legacy.body.snapshotSaved).toBe(false);
    expect(await periodRows(t.company.id)).toHaveLength(0);
  });

  it("POST without the tax permission is refused and writes nothing", async () => {
    const t = await h.createTenant({ role: "bookkeeper" });
    const res = await t.as.post(`/api/vat/autopilot/calculate/${t.company.id}`, body);
    expect(res.status, res.text).toBe(403);
    expect(await periodRows(t.company.id)).toHaveLength(0);
  });

  it("POST with the tax permission saves the snapshot; unknown body fields are rejected", async () => {
    const t = await h.createTenant({ role: "accountant" });
    const url = `/api/vat/autopilot/calculate/${t.company.id}`;
    const saved = await t.as.post(url, body);
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body.snapshotSaved).toBe(true);
    expect(saved.body.periodId).toBeTruthy();
    expect(await periodRows(t.company.id)).toHaveLength(1);
    const bad = await t.as.post(url, { ...body, outputVat: 1 });
    expect(bad.status, bad.text).toBe(400);
  });
});
