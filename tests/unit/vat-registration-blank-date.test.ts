import { describe, expect, it } from "vitest";
import { withoutBlankRegistrationDate } from "../../shared/vat-registration";

describe("T-1093 firm client edit never clears the registration date", () => {
  it("drops a blank or null date and keeps the other fields", () => {
    expect(withoutBlankRegistrationDate({ taxRegistrationDate: "", industry: "x" })).toEqual({
      industry: "x",
    });
    expect(withoutBlankRegistrationDate({ taxRegistrationDate: null })).toEqual({});
  });
  it("keeps a real date and an absent one", () => {
    expect(withoutBlankRegistrationDate({ taxRegistrationDate: "2026-03-05" })).toEqual({
      taxRegistrationDate: "2026-03-05",
    });
    expect(withoutBlankRegistrationDate({ industry: "x" })).toEqual({ industry: "x" });
  });
});
