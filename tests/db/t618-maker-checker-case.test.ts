/**
 * T-618: the VAT workpaper maker-checker path match must be case-insensitive like Express
 * routing, otherwise a preparer reaches the checker-side generate-return via `/Generate-Return`.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const TRN = "100000000000003";

describe("T-618 maker-checker path match is case-insensitive", () => {
  it("workpaperRequestSide classifies mixed-case paths like lower case", async () => {
    const { workpaperRequestSide } = await import("../../server/routes/firm-vat-workspace.routes");
    expect(workpaperRequestSide("POST", "/abc/Generate-Return")).toBe("review");
    expect(workpaperRequestSide("POST", "/abc/GENERATE-RETURN/")).toBe("review");
    expect(workpaperRequestSide("PATCH", "/abc/Status")).toBe("transition");
  });

  it("a preparer is denied generate-return in any case", async () => {
    const owner = await h.createTenant({ name: "T618Owner", firmRole: "firm_owner" });
    const preparer = await h.createTenant({ name: "T618Preparer" });
    await h.sql(`UPDATE users SET firm_role = 'preparer' WHERE id = $1`, [preparer.user.id]);
    const client = await owner.as.post("/api/firm/clients", {
      name: "T618 Client LLC",
      trnVatNumber: TRN,
    });
    expect(client.status, client.text).toBe(201);
    const assigned = await owner.as.post(`/api/firm/clients/${client.body.id}/assign-staff`, {
      staffUserId: preparer.user.id,
      action: "assign",
    });
    expect(assigned.status, assigned.text).toBe(200);
    const created = await preparer.as.post("/api/firm/vat-workpapers", {
      companyId: client.body.id,
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(created.status, created.text).toBe(201);
    const base = `/api/firm/vat-workpapers/${created.body.id}`;

    for (const seg of ["generate-return", "Generate-Return", "GENERATE-RETURN"]) {
      const r = await preparer.as.post(`${base}/${seg}`, {});
      expect(r.status, `${seg}: ${r.text}`).toBe(403);
      expect(r.body.code, seg).toBe("FIRM_WORKPAPER_REVIEW_DENIED");
    }
  });
});
