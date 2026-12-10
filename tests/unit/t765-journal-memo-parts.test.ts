/**
 * T-765: a generated memo ("فاتورة مورد PF-1 - current") is split so only the person-typed part
 * (the vendor / customer name, free text) is translate="no"; the generated Arabic prefix stays
 * visible to the Arabic runtime gate.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import arJournal from "../../client/src/locales/ar/journal.json";
import { JournalText } from "../../client/src/components/JournalText";
import {
  localizeJournalLineParts,
  localizeJournalMemo,
  localizeJournalMemoParts,
} from "../../client/src/lib/journal-memo";

const ar = arJournal as Record<string, string>;

describe("journal memo parts (T-765)", () => {
  it("marks only the party name as user text for a stored key", () => {
    const source = {
      memo: "Vendor Bill PF-1 - current",
      memoKey: "vendorBill",
      memoParams: { ref: "PF-1", party: "current" },
    };
    const parts = localizeJournalMemoParts(ar, source.memo, "ar", source);
    expect(parts.filter((p) => p.user).map((p) => p.text)).toEqual(["current"]);
    expect(
      parts
        .filter((p) => !p.user)
        .map((p) => p.text)
        .join("")
    ).toContain("فاتورة مورد");
    // The plain string is unchanged by the split.
    expect(parts.map((p) => p.text).join("")).toBe(
      localizeJournalMemo(ar, source.memo, "ar", source)
    );
  });

  it("splits a legacy English memo (no key) the same way", () => {
    const parts = localizeJournalMemoParts(ar, "Sales Invoice INV-9 - شركة الأطلس", "ar");
    expect(parts.filter((p) => p.user).map((p) => p.text)).toEqual(["شركة الأطلس"]);
    expect(parts.find((p) => !p.user)?.text).toContain("فاتورة مبيعات");
  });

  it("treats a memo typed by hand, and any English memo, as user text", () => {
    expect(localizeJournalMemoParts(ar, "Rent for the office", "ar")).toEqual([
      { text: "Rent for the office", user: true },
    ]);
    expect(localizeJournalMemoParts(ar, "Vendor Bill PF-1 - x", "en")).toEqual([
      { text: "Vendor Bill PF-1 - x", user: true },
    ]);
    expect(localizeJournalMemoParts(ar, "", "ar")).toEqual([]);
  });

  it("splits line descriptions too", () => {
    const parts = localizeJournalLineParts(ar, "ar", { description: "Bill PF-2 - Acme" });
    expect(parts.filter((p) => p.user).map((p) => p.text)).toEqual(["Acme"]);
    expect(parts.some((p) => !p.user && /[؀-ۿ]/.test(p.text))).toBe(true);
  });

  it("renders translate=no on the name span only", () => {
    const parts = localizeJournalMemoParts(ar, "Sales Invoice INV-9 - Acme", "ar");
    const html = renderToStaticMarkup(createElement(JournalText, { parts }));
    expect(html).toMatch(/<span translate="no" dir="auto"[^>]*>Acme<\/span>/);
    expect(html.match(/translate="no"/g)).toHaveLength(1);
    expect(html).toContain("فاتورة مبيعات");
  });
});
