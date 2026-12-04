/**
 * T-308: one UAE TRN rule (15 digits, starts with 100; spaces, hyphens and Arabic-Indic digits
 * folded) at every entry point: company preferences, register payloads, the engine's
 * input-VAT-without-supplier-TRN check and the e-invoice buyer check.
 */
import { describe, expect, it } from "vitest";
import { companyPreferencesSchema } from "../../shared/schema-values";
import { registerSchema, trnSchema, optionalTrnSchema } from "../../shared/validators";
import { isValidUaeTrn, validateUaeTrn } from "../../shared/uae-trn";
import { inputVatWithoutSupplierTrn, type VatContribution } from "../../server/tax/vat-engine";
import { reportingRequired } from "../../server/services/einvoice/tracks";

const GOOD = "100123456789012";
const GOOD_FORMS = [
  GOOD,
  "100 1234 5678 9012",
  "100-1234-5678-9012",
  " 100123456789012 ",
  "١٠٠١٢٣٤٥٦٧٨٩٠١٢", // Arabic-Indic digits
];
const BAD = "123456789012345";
const REGISTER = { email: "a@example.com", password: "Passw0rd!x", name: "Ann" };

describe("shared TRN rule", () => {
  it("accepts 100-prefixed 15 digits in every spelling and returns plain digits", () => {
    for (const raw of GOOD_FORMS) {
      expect(validateUaeTrn(raw), raw).toMatchObject({ valid: true, trn: GOOD });
      expect(isValidUaeTrn(raw)).toBe(true);
    }
  });

  it("refuses other prefixes, wrong lengths and non-digits", () => {
    for (const raw of [BAD, "999999999999999", "10012345678901", "1001234567890123", "abc", ""]) {
      expect(isValidUaeTrn(raw), raw).toBe(false);
    }
    expect(isValidUaeTrn(null)).toBe(false);
  });
});

describe("company preferences", () => {
  it("refuses a 15-digit TRN without the 100 prefix with a field error", () => {
    const r = companyPreferencesSchema.safeParse({ trnVatNumber: BAD });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues[0].path).toEqual(["trnVatNumber"]);
      expect(r.error.issues[0].message).toBe("TRN must start with 100");
    }
    const short = companyPreferencesSchema.safeParse({ trnVatNumber: "12" });
    expect(short.success).toBe(false);
    if (!short.success) expect(short.error.issues[0].message).toBe("TRN must be exactly 15 digits");
  });

  it("accepts every good spelling, an empty string (clears), null and an omitted field", () => {
    for (const raw of GOOD_FORMS) {
      expect(companyPreferencesSchema.parse({ trnVatNumber: raw }).trnVatNumber, raw).toBe(GOOD);
    }
    expect(companyPreferencesSchema.parse({ trnVatNumber: "" }).trnVatNumber).toBeNull();
    expect(companyPreferencesSchema.parse({ trnVatNumber: null }).trnVatNumber).toBeNull();
    expect(companyPreferencesSchema.parse({}).trnVatNumber).toBeUndefined();
  });
});

describe("register payloads", () => {
  it("trnSchema and optionalTrnSchema refuse 123456789012345", () => {
    expect(trnSchema.safeParse(BAD).success).toBe(false);
    expect(optionalTrnSchema.safeParse(BAD).success).toBe(false);
    expect(registerSchema.safeParse({ ...REGISTER, trn: BAD }).success).toBe(false);
  });

  it("accepts good spellings, normalised to plain digits, and an omitted or blank TRN", () => {
    for (const raw of GOOD_FORMS) {
      expect(registerSchema.parse({ ...REGISTER, trn: raw }).trn, raw).toBe(GOOD);
      expect(trnSchema.parse(raw)).toBe(GOOD);
    }
    expect(registerSchema.parse(REGISTER).trn).toBeUndefined();
    expect(registerSchema.parse({ ...REGISTER, trn: "" }).trn).toBeUndefined();
  });
});

describe("consumer-side checks stay at 15 digits (never narrower than supplier entry and generation)", () => {
  const bill = (counterpartyTrn: string | null): VatContribution => ({
    sourceType: "bill",
    sourceId: "b1",
    reference: "B-1",
    date: "2026-08-12",
    counterparty: "Supplier",
    counterpartyTrn,
    emirate: null,
    family: "purchase",
    boxes: { box9ExpensesVat: 5000 },
    category: "purchases",
    inLedger: true,
  });

  it("the engine does not flag a 15-digit supplier TRN without the 100 prefix", () => {
    for (const trn of ["999999999999999", BAD, "1 2345 6789 0123 45", "١٢٣٤٥٦٧٨٩٠١٢٣٤٥"]) {
      expect(inputVatWithoutSupplierTrn([bill(trn)]), trn).toEqual([]);
    }
  });

  it("the engine flags a malformed (14-digit) or missing supplier TRN", () => {
    for (const trn of ["10012345678901", "abc", null]) {
      const issues = inputVatWithoutSupplierTrn([bill(trn)]);
      expect(issues.map((i) => i.code)).toEqual(["INPUT_VAT_NO_SUPPLIER_TRN"]);
    }
  });

  it("does not flag a valid supplier TRN in any spelling", () => {
    for (const raw of GOOD_FORMS) expect(inputVatWithoutSupplierTrn([bill(raw)]), raw).toEqual([]);
  });

  it("reportingRequired is true for a normalised 15-digit TRN, with or without 100", () => {
    for (const trn of [GOOD, BAD, "123 4567-8901 2345", "١٢٣٤٥٦٧٨٩٠١٢٣٤٥"]) {
      expect(reportingRequired({ customerTrn: trn }), trn).toBe(true);
    }
    expect(reportingRequired({ customerTrn: "10012345678901" })).toBe(false);
  });

  it("firm client TRNs use the 100 rule", async () => {
    const { zOptionalClientTrn } = await import("../../server/services/firm-clients.service");
    expect(zOptionalClientTrn.safeParse(BAD).success).toBe(false);
    expect(zOptionalClientTrn.parse("100 1234-5678 9012")).toBe(GOOD);
    expect(zOptionalClientTrn.parse("")).toBeUndefined();
  });
});
