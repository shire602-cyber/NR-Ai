import { describe, expect, it } from "vitest";
import { resolveCountryCode } from "../../shared/countries";
import { countryCode, validateForEInvoicing } from "../../server/services/einvoice.service";

describe("buyer country resolution (T-576)", () => {
  it.each([
    ["Germany", "DE"],
    ["ألمانيا", "DE"],
    ["Pakistan", "PK"],
    ["باكستان", "PK"],
    ["UAE", "AE"],
    ["U.A.E.", "AE"],
    ["U.A.E", "AE"],
    ["Emirates", "AE"],
    ["United Arab Emirates", "AE"],
    ["الإمارات العربية المتحدة", "AE"],
    ["de", "DE"],
    ["DEU", "DE"],
    ["  saudi arabia ", "SA"],
    ["KSA", "SA"],
    ["USA", "US"],
  ])("%s -> %s", (raw, expected) => {
    expect(resolveCountryCode(raw)).toBe(expected);
    expect(countryCode(raw)).toBe(expected);
  });

  it.each([
    "Dubai",
    "DUBAI",
    "Abu Dhabi",
    "Sharjah",
    "Ajman",
    "Umm Al Quwain",
    "Umm Al-Quwain",
    "Ras Al Khaimah",
    "Ras al-Khaimah",
    "RAK",
    "Fujairah",
    "Al Ain",
    "United Arab Emirate",
    "U.A.E.",
    "الامارات",
    "دبي",
    "أبوظبي",
    "أبو ظبي",
    "الشارقة",
    "عجمان",
    "أم القيوين",
    "رأس الخيمة",
    "الفجيرة",
    "العين",
  ])("emirate or UAE spelling %s -> AE", (raw) => {
    expect(resolveCountryCode(raw)).toBe("AE");
  });

  it("returns null for unknown values and never falls back to AE", () => {
    expect(resolveCountryCode("Narnia")).toBeNull();
    expect(resolveCountryCode("ZZ")).toBeNull();
    expect(resolveCountryCode("")).toBeNull();
    expect(countryCode("Narnia")).not.toBe("AE");
  });

  it("flags an unresolvable buyer country in validation", () => {
    const invoice = {
      id: "i1",
      number: "INV-1",
      date: new Date("2026-01-05"),
      currency: "AED",
      customerName: "Buyer",
    } as never;
    const company = { id: "c1", name: "Seller", trnVatNumber: "100123456789003" } as never;
    const issues = validateForEInvoicing(invoice, [], company, {
      customer: { name: "Buyer", country: "Narnia" },
    });
    expect(issues.some((i) => i.code === "EINVOICE_BUYER_COUNTRY_UNRESOLVED")).toBe(true);
    const ok = validateForEInvoicing(invoice, [], company, {
      customer: { name: "Buyer", country: "Germany" },
    });
    expect(ok.some((i) => i.code === "EINVOICE_BUYER_COUNTRY_UNRESOLVED")).toBe(false);
  });
});
