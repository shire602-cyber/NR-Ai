/**
 * T-278: the compliance dashboard's `unposted_documents` check must not count voided or
 * cancelled documents, in either the numerator or the denominator.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function insertInvoice(companyId: string, number: string, status: string) {
  await h.sql(
    `INSERT INTO invoices (company_id, number, customer_name, date, status)
     VALUES ($1, $2, 'Customer', now(), $3)`,
    [companyId, number, status]
  );
}

async function insertJournal(
  companyId: string,
  userId: string,
  entryNumber: string,
  status: string
) {
  await h.sql(
    `INSERT INTO journal_entries (company_id, created_by, entry_number, date, status)
     VALUES ($1, $4, $2, now(), $3)`,
    [companyId, entryNumber, status, userId]
  );
}

describe("T-278: unposted_documents ignores voided documents", () => {
  it("counts a posted and a draft invoice, not the voided one", async () => {
    const t = await h.createTenant({ name: "T278Invoices" });
    const cid = t.company.id;
    await insertInvoice(cid, "T278-1", "sent");
    await insertInvoice(cid, "T278-2", "draft");
    await insertInvoice(cid, "T278-3", "void");
    await insertInvoice(cid, "T278-4", "cancelled");

    const { computeAuditReadiness } =
      await import("../../server/routes/compliance-dashboard.routes");
    const { checks } = await computeAuditReadiness(cid, []);
    const c = checks.find((x) => x.key === "unposted_documents")!;
    expect(c.explanationParams.total).toBe(2);
    expect(c.explanationParams.unposted).toBe(1);
    expect(c.explanationParams.invoices).toBe(1);
    expect(c.score).toBe(10); // weight 20 * (1 - 1/2)
    expect(c.status).toBe("partial");
  });

  it("counts a posted and a draft journal, not the voided one", async () => {
    const t = await h.createTenant({ name: "T278Journals" });
    const cid = t.company.id;
    await insertJournal(cid, t.user.id, "T278-J1", "posted");
    await insertJournal(cid, t.user.id, "T278-J2", "draft");
    await insertJournal(cid, t.user.id, "T278-J3", "void");

    const { computeAuditReadiness } =
      await import("../../server/routes/compliance-dashboard.routes");
    const { checks } = await computeAuditReadiness(cid, []);
    const c = checks.find((x) => x.key === "unposted_documents")!;
    expect(c.explanationParams.total).toBe(2);
    expect(c.explanationParams.unposted).toBe(1);
    expect(c.explanationParams.journals).toBe(1);
  });

  it("is not applicable when every document is voided", async () => {
    const t = await h.createTenant({ name: "T278AllVoid" });
    await insertInvoice(t.company.id, "T278-V1", "void");

    const { computeAuditReadiness } =
      await import("../../server/routes/compliance-dashboard.routes");
    const { checks } = await computeAuditReadiness(t.company.id, []);
    const c = checks.find((x) => x.key === "unposted_documents")!;
    expect(c.status).toBe("not_applicable");
  });
});
