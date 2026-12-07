import { describe, expect, it } from "vitest";
import { planCorrection, type AuditNote } from "../../scripts/ops/t696-queries";

const note = (over: Partial<AuditNote> = {}): AuditNote => ({
  companyId: "c1",
  companyName: "Co",
  noteId: "n1",
  number: "DN-1",
  noteDate: "2026-03-10",
  entryId: "e1",
  entryDate: "2026-03-10",
  vatAccountId: "vat",
  vat1050Fils: 100,
  correctedFils: 0,
  costLines: [
    { accountId: "a", code: "5010", name: "A", creditFils: 1000 },
    { accountId: "b", code: "5020", name: "B", creditFils: 1000 },
    { accountId: "c", code: "5030", name: "C", creditFils: 1000 },
  ],
  needsManualReview: false,
  ...over,
});

describe("T-696 planCorrection", () => {
  it("debits 1050 and credits the cost lines pro rata, summing back exactly (largest remainder)", () => {
    const p = planCorrection(note());
    const lines = p.lines!;
    expect(lines[0]).toMatchObject({ code: "1050", debitFils: 100 });
    const credits = lines.slice(1).map((l) => l.creditFils);
    expect(credits).toEqual([34, 33, 33]);
    expect(credits.reduce((s, n) => s! + n!, 0)).toBe(100);
    expect(p.date).toBe("2026-03-10");
    expect(p.idempotencyKey).toBe("t696_vendor_debit_note_vat:n1");
  });

  it("weights by what each line credited", () => {
    const p = planCorrection(
      note({
        vat1050Fils: 500,
        costLines: [
          { accountId: "a", code: "5010", name: "A", creditFils: 6000 },
          { accountId: "b", code: "5020", name: "B", creditFils: 4000 },
        ],
      })
    );
    expect(p.lines!.slice(1).map((l) => l.creditFils)).toEqual([300, 200]);
  });

  it("refuses to plan a reverse-charge note or one without cost lines", () => {
    expect(planCorrection(note({ needsManualReview: true })).lines).toBeNull();
    expect(planCorrection(note({ costLines: [] })).skipReason).toMatch(/no cost line/);
  });
});
