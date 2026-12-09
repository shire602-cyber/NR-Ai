import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ledgerExportBlocked,
  packSourcesPending,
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
