/**
 * T-1073: the bill, debit note and credit note screens mark the company's dashboard and report
 * figures stale after each save that posts to the ledger, for the company the save was sent for
 * (captured in onMutate, as ReceivePayment does).
 *
 * Why a source test and not a behaviour test: these pages (BillPay is ~3,000 lines, the debit note
 * void/apply dialogs are not exported) cannot be mounted through the form harness with a real
 * save; the helper itself is covered by company-figures-stale.test.ts. This pins the wiring.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (f: string) => readFileSync(`client/src/pages/${f}`, "utf8");
const calls = (src: string) =>
  src.match(/markCompanyFiguresStale\(\s*queryClient,\s*ctx\.companyId,?\s*\)/g)?.length ?? 0;
const captures = (src: string) => src.match(/onMutate: \(\) => \(\{ companyId/g)?.length ?? 0;

describe("T-1073 figures go stale after ledger saves", () => {
  it.each([
    ["BillPay.tsx", 5], // revise, approve, void, pay, pay with no answer
    ["DebitNoteEditor.tsx", 2], // issue (+ applied-failed path where the note still posted)
    ["DebitNotes.tsx", 2], // void, apply
    ["CreditNotes.tsx", 1], // issue / void
  ])("%s refreshes after its posting saves", (file, n) => {
    const src = read(file);
    expect(src).toContain('from "@/lib/company-figures"');
    expect(calls(src)).toBe(n);
    expect(captures(src)).toBeGreaterThanOrEqual(1);
  });
});
