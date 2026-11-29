/**
 * T-052: AI routes on the real app. Another tenant's classification id answers exactly like a
 * nonexistent one (no row-existence oracle) and nothing is written; a non-member naming a
 * company gets the documented 403 COMPANY_ACCESS_DENIED from companyRolePolicy, which answers
 * before the AI handlers (docs/platform-rules.md).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { insertRow, snapshotRow } from "./row-factory";

const h = useHarness();

describe("T-052 AI tenancy on the real app", () => {
  it("classification feedback: tenant A's id looks the same as a missing id and is not written", async () => {
    const a = await h.createTenant({ name: "T052A" });
    const b = await h.createSecondTenant({ name: "T052B" });
    const id = await insertRow(
      h.sql,
      "transaction_classifications",
      { companyId: a.company.id, userId: a.user.id },
      { was_accepted: null }
    );
    const before = await snapshotRow(h.sql, "transaction_classifications", id);

    const foreign = await b.as.post("/api/ai/classification-feedback", {
      classificationId: id,
      wasAccepted: true,
    });
    const missing = await b.as.post("/api/ai/classification-feedback", {
      classificationId: randomUUID(),
      wasAccepted: true,
    });
    expect(foreign.status, foreign.text).toBe(404);
    expect(foreign.status).toBe(missing.status);
    expect(foreign.body).toEqual(missing.body);
    expect(await snapshotRow(h.sql, "transaction_classifications", id)).toBe(before);
  });

  it("POST /api/ask naming another tenant's company is the documented 403", async () => {
    const a = await h.createTenant({ name: "T052C" });
    const b = await h.createSecondTenant({ name: "T052D" });
    const r = await b.as.post("/api/ask", { companyId: a.company.id, message: "hi" });
    expect(r.status, r.text).toBe(403);
    expect(r.body.code).toBe("COMPANY_ACCESS_DENIED");
  });
});
