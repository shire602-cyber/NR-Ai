import { describe, expect, it } from "vitest";
import { capCompanyRoleAtLevel } from "../../shared/access";

describe("capCompanyRoleAtLevel (T-430)", () => {
  it("returns the stored role unchanged for a direct membership (no level)", () => {
    for (const level of [null, undefined, "", "bogus"]) {
      expect(capCompanyRoleAtLevel("owner", level)).toBe("owner");
      expect(capCompanyRoleAtLevel("admin", level)).toBe("admin");
      expect(capCompanyRoleAtLevel("accountant", level)).toBe("accountant");
    }
  });

  it.each([
    ["view", "viewer"],
    ["bookkeeping", "bookkeeper"],
    ["full", "accountant"],
  ])("caps owner and admin at the %s ceiling (%s)", (level, ceiling) => {
    expect(capCompanyRoleAtLevel("owner", level)).toBe(ceiling);
    expect(capCompanyRoleAtLevel("admin", level)).toBe(ceiling);
  });

  it.each(["superuser", "cfo", "", "OWNER", "toString", "constructor"])(
    "caps the unknown role %j at the ceiling",
    (role) => {
      expect(capCompanyRoleAtLevel(role, "view")).toBe("viewer");
      expect(capCompanyRoleAtLevel(role, "bookkeeping")).toBe("bookkeeper");
      expect(capCompanyRoleAtLevel(role, "full")).toBe("accountant");
    }
  );

  it("caps the ladder roles at the ceiling and never raises one", () => {
    expect(capCompanyRoleAtLevel("accountant", "view")).toBe("viewer");
    expect(capCompanyRoleAtLevel("accountant", "bookkeeping")).toBe("bookkeeper");
    expect(capCompanyRoleAtLevel("accountant", "full")).toBe("accountant");
    expect(capCompanyRoleAtLevel("bookkeeper", "view")).toBe("viewer");
    expect(capCompanyRoleAtLevel("bookkeeper", "full")).toBe("bookkeeper");
    expect(capCompanyRoleAtLevel("viewer", "full")).toBe("viewer");
  });

  it("never raises approver or employee to a ceiling above them", () => {
    for (const role of ["approver", "employee"]) {
      for (const level of ["view", "bookkeeping", "full"]) {
        expect(capCompanyRoleAtLevel(role, level)).toBe(role);
      }
    }
  });
});
