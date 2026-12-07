/**
 * T-702: while a locale's catalogs are still loading, `useTranslation` hands out a lookup view that
 * echoes the key for a missing entry (client/src/lib/i18n.ts, withFallback). The Arabic ledger row
 * must then show the stored English text, never `journal.memo.line.docOnly`.
 */
import { describe, expect, it } from "vitest";
import enJournal from "../../client/src/locales/en/journal.json";
import { localizeJournalLine, localizeJournalMemo } from "../../client/src/lib/journal-memo";

const echoing = (loaded: Record<string, string>) =>
  new Proxy(loaded, {
    get: (target, prop) => (typeof prop === "string" ? (target[prop] ?? prop) : undefined),
  });

describe("T-702 journal text while the journal catalog is not loaded", () => {
  const notLoaded = echoing({});

  it("a keyed line keeps its stored text", () => {
    const text = localizeJournalLine(notLoaded, "ar", {
      description: "ADJ-0001",
      lineKey: "docOnly",
      lineParams: { doc: "ADJ-0001" },
    });
    expect(text).toBe("ADJ-0001");
  });

  it("an un-keyed line and a memo keep their stored text", () => {
    expect(localizeJournalLine(notLoaded, "ar", { description: "Capital in" })).toBe("Capital in");
    expect(localizeJournalMemo(notLoaded, "Capital in", "ar")).toBe("Capital in");
  });

  it("renders the catalog template once loaded", () => {
    const loaded = echoing(enJournal as Record<string, string>);
    expect(
      localizeJournalLine(loaded, "ar", {
        description: "ADJ-0001",
        lineKey: "docStockIn",
        lineParams: { doc: "ADJ-0001" },
      })
    ).toBe("ADJ-0001 - stock in");
  });
});
