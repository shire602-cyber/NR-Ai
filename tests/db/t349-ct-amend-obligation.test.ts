/**
 * T-349: a draft CT amendment (same tax_period_end, higher amendment_number) must not undo the
 * original filing in the compliance obligation. The period counts as filed if any non-void row is
 * filed, paid or amended; relatedEntityId still points at the latest row.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const insertRow = (t: Tenant, status: string, amendmentNumber: number, createdAt: string) =>
  h.sql(
    `INSERT INTO corporate_tax_returns
       (company_id, tax_period_start, tax_period_end, status, amendment_number, created_at)
     VALUES ($1, '2025-01-01', '2025-12-31', $2, $3, $4) RETURNING id`,
    [t.company.id, status, amendmentNumber, createdAt]
  );

async function ctSpec(t: Tenant) {
  const { buildObligationSpecs } =
    await import("../../server/services/compliance-obligations.service");
  const specs = await buildObligationSpecs(t.company.id, 2026);
  return specs.find((s) => s.key === "ct:2025-12-31");
}

describe("T-349 CT amendment keeps the original filing counted", () => {
  it("filed original plus draft amendment is completed and points at the amendment", async () => {
    const t = await h.createTenant({ name: "T349a" });
    await insertRow(t, "filed", 0, "2026-03-01T08:00:00Z");
    const amend = await insertRow(t, "draft", 1, "2026-10-15T08:00:00Z");
    const spec = await ctSpec(t);
    expect(spec?.dueDate < "2026-12-01").toBe(true);
    expect(spec?.completed).toBe(true);
    expect(spec?.relatedEntityId).toBe((amend[0] as { id: string }).id);
    expect(spec?.detail).toContain("amendment in progress");
  });

  it("only a draft row is not completed", async () => {
    const t = await h.createTenant({ name: "T349b" });
    await insertRow(t, "draft", 0, "2026-03-01T08:00:00Z");
    const spec = await ctSpec(t);
    expect(spec?.completed).toBe(false);
  });

  it("insertion order does not matter", async () => {
    const t = await h.createTenant({ name: "T349c" });
    const amend = await insertRow(t, "draft", 1, "2026-10-15T08:00:00Z");
    await insertRow(t, "filed", 0, "2026-03-01T08:00:00Z");
    const spec = await ctSpec(t);
    expect(spec?.completed).toBe(true);
    expect(spec?.relatedEntityId).toBe((amend[0] as { id: string }).id);
  });
});
