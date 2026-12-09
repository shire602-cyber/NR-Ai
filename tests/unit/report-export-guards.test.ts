import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ledgerExportBlocked,
  packSourcesPending,
  packSourcesWantedOnLanding,
  packSourcesReady,
} from "../../client/src/pages/reports/model/exportGuards";

const loaded = {
  reportLoadErrors: { pl: null, bs: null, vat: null, tb: null },
  profitLoss: {},
  balanceSheet: {},
  vatSummary: {},
  trialBalance: {},
};

describe("report export guards (T-585)", () => {
  it("T-708: pending while a source has no data and no error, so the pack button stays disabled", () => {
    expect(packSourcesPending({ ...loaded, vatSummary: undefined })).toBe(true);
    expect(packSourcesPending(loaded)).toBe(false);
    const errored = { pl: null, bs: null, tb: null, vat: { error: new Error("x") } };
    expect(
      packSourcesPending({ ...loaded, vatSummary: undefined, reportLoadErrors: errored })
    ).toBe(false);
  });

  it("allows a pack when all four sources loaded", () => {
    expect(packSourcesReady(loaded)).toBe(true);
  });

  it.each(["pl", "bs", "vat", "tb"] as const)("refuses a pack when %s has an error", (key) => {
    const errors = { pl: null, bs: null, vat: null, tb: null, [key]: { error: new Error("x") } };
    expect(packSourcesReady({ ...loaded, reportLoadErrors: errors })).toBe(false);
  });

  it.each(["profitLoss", "balanceSheet", "vatSummary", "trialBalance"] as const)(
    "refuses a pack when %s has no data yet",
    (key) => {
      expect(packSourcesReady({ ...loaded, [key]: undefined })).toBe(false);
    }
  );

  it("blocks the ledger export only when the journal is capped", () => {
    expect(ledgerExportBlocked("ledger", true)).toBe(true);
    expect(ledgerExportBlocked("ledger", false)).toBe(false);
    expect(ledgerExportBlocked("pl", true)).toBe(false);
  });

  it.each(["en", "ar"])("%s cap notice no longer mentions Excel", (locale) => {
    const cat = JSON.parse(
      readFileSync(`client/src/locales/${locale}/reportCenter.json`, "utf8")
    ) as Record<string, string>;
    expect(cat["reportCenter.ledgerCap.export"]).toBeTruthy();
    expect(cat["reportCenter.ledgerCap.export"]).not.toMatch(/excel/i);
    expect(cat["reportCenter.ledgerCap.exportBlocked"]).toBeTruthy();
  });
});

describe("pack sources on the catalogue landing", () => {
  it("loads P&L, balance sheet, VAT and TB on the default reports landing so the pack button can enable", () => {
    expect(packSourcesWantedOnLanding("reports", false, true)).toBe(true);
    // With the sources never requested the button would be pending (disabled) forever.
    expect(packSourcesPending({ ...loaded, profitLoss: undefined })).toBe(true);
  });

  it("does not add pack queries once a report is focused or on other workspace tabs", () => {
    expect(packSourcesWantedOnLanding("reports", true, true)).toBe(false);
    expect(packSourcesWantedOnLanding("home", false, true)).toBe(false);
  });

  it("a non-manager on the landing does not load the pack sources", () => {
    expect(packSourcesWantedOnLanding("reports", false, false)).toBe(false);
  });

  it("wires the four pack queries to the landing rule", () => {
    // Source inspection: the hook needs a full React Query/page context to render.
    const src = readFileSync("client/src/pages/reports/hooks/useReportsDataQueries.ts", "utf8");
    for (const id of ["profit-loss", "balance-sheet", "vat-summary", "trial-balance"]) {
      expect(src).toContain(`enabled: shouldLoadPackData("${id}")`);
    }
  });
});
