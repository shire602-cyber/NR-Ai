/**
 * T-286: a journal entry voided through the ledger's `voidEntry` (status stays 'posted',
 * reversal_kind = 'voided', plus a mirror reversal entry) must not count in the compliance
 * dashboard's `unposted_documents` check; an ordinary draft still does.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness } from "./harness";

const h = useHarness();

describe("T-286: unposted_documents ignores journals voided via voidEntry", () => {
  it("excludes the voided entry and its reversal, still counts an ordinary draft", async () => {
    const t = await h.createTenant({ name: "T286VoidJe" });
    const cid = t.company.id;
    const today = new Date().toISOString().slice(0, 10);

    const kept = await postJournalEntry(t, {
      date: today,
      lines: [
        { code: "1020", debit: 1000 },
        { code: "4020", credit: 1000 },
      ],
    });
    const toVoid = await postJournalEntry(t, {
      date: today,
      lines: [
        { code: "1020", debit: 500 },
        { code: "4020", credit: 500 },
      ],
    });
    expect(kept.id).not.toBe(toVoid.id);

    // Ordinary draft (fixture insert, same shape as the T-278 test).
    await h.sql(
      `INSERT INTO journal_entries (company_id, created_by, entry_number, date, status)
       VALUES ($1, $2, 'T286-DRAFT', now(), 'draft')`,
      [cid, t.user.id]
    );

    const { voidEntry } = await import("../../server/ledger");
    await voidEntry(toVoid.id, { reason: "T-286" }, { actorId: t.user.id, companyId: cid });

    const rows = await h.sql<{ reversal_kind: string | null }>(
      `SELECT reversal_kind FROM journal_entries WHERE id = $1`,
      [toVoid.id]
    );
    expect(rows[0].reversal_kind).toBe("voided");

    const { computeAuditReadiness } =
      await import("../../server/routes/compliance-dashboard.routes");
    const { checks } = await computeAuditReadiness(cid, []);
    const c = checks.find((x) => x.key === "unposted_documents")!;
    // Counted: the kept posted entry and the draft. Not counted: voided entry + its reversal.
    expect(c.explanationParams.total).toBe(2);
    expect(c.explanationParams.unposted).toBe(1);
    expect(c.explanationParams.journals).toBe(1);
  });
});
