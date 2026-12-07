import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { contactsMissingBuyerEndpoint } from "../../server/services/einvoice/readiness";

const c = (id: string, trnNumber: string | null, isCustomer = true, country = "US") => ({
  id,
  name: id,
  trnNumber,
  isCustomer,
  country,
});

describe("e-invoice readiness: buyer with no TRN and no Peppol endpoint (IBT-049)", () => {
  it("flags a no-TRN, no-Peppol customer but not one with a TRN or an endpoint", () => {
    const flagged = contactsMissingBuyerEndpoint(
      [c("none", null), c("blank", "  "), c("trn", "100123456789003"), c("peppol", null)],
      [{ contactId: "peppol", participantId: "1234567890" }]
    );
    expect(flagged.map((x) => x.id)).toEqual(["none", "blank"]);
  });

  it("does not flag a no-TRN UAE contact: the builder defaults it to 9900000098 (T-723)", () => {
    const flagged = contactsMissingBuyerEndpoint(
      [
        c("ae", null, true, "AE"),
        c("uae", null, true, "UAE"),
        c("blank", null, true, ""),
        c("foreign", null, true, "US"),
      ],
      []
    );
    expect(flagged.map((x) => x.id)).toEqual(["foreign"]);
  });

  it("ignores supplier-only contacts and endpoint rows without a participant id", () => {
    const flagged = contactsMissingBuyerEndpoint(
      [c("sup", null, false), c("empty", null)],
      [{ contactId: "empty", participantId: null }]
    );
    expect(flagged.map((x) => x.id)).toEqual(["empty"]);
  });

  it("has the checklist copy in English and Arabic", () => {
    for (const lang of ["en", "ar"]) {
      const j = JSON.parse(
        readFileSync(`client/src/locales/${lang}/launchProof.json`, "utf8")
      ) as Record<string, string>;
      for (const p of ["Item", "Done", "Hint"]) {
        expect(j[`launchProof.readiness${p}_buyer_endpoint`]?.length).toBeGreaterThan(10);
        expect(j[`launchProof.readiness${p}_buyer_endpoint`]).not.toMatch(/peppol/i);
      }
    }
  });
});
