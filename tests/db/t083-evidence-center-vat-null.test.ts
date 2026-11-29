/**
 * T-083: the Evidence Center never derives a VAT payable or refund from output minus input.
 * A company with no VAT workpaper has no engine Box 14, so both figures are null.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-083 evidence center VAT figures", () => {
  it("returns null vatNetPayable and refundExposure when Box 14 is absent", async () => {
    const t = await h.createTenant();
    const { buildEvidenceCenter } = await import("../../server/services/evidence-center.service");
    const center = await buildEvidenceCenter(t.company.id);
    expect(center.totals.vatNetPayable).toBeNull();
    expect(center.totals.refundExposure).toBeNull();
    // The base figures stay numeric; only the derived ones are uncomputable.
    expect(center.totals.vatOutputVat).toBe(0);
    expect(center.totals.vatInputVat).toBe(0);
  });
});
