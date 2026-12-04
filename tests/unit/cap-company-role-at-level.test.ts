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

  it.each(["cfo", "OWNER", " Owner "])(
    "caps %j (normalises to owner/admin) at the ceiling",
    (role) => {
      expect(capCompanyRoleAtLevel(role, "view")).toBe("viewer");
      expect(capCompanyRoleAtLevel(role, "bookkeeping")).toBe("bookkeeper");
      expect(capCompanyRoleAtLevel(role, "full")).toBe("accountant");
    }
  );

  it.each(["superuser", "", "toString", "constructor"])(
    "treats the unknown role %j as employee, then caps it",
    (role) => {
      expect(capCompanyRoleAtLevel(role, "view")).toBe("viewer");
      expect(capCompanyRoleAtLevel(role, "bookkeeping")).toBe("employee");
      expect(capCompanyRoleAtLevel(role, "full")).toBe("employee");
    }
  );

  it.each(["readonly", "read_only", "Viewer"])("never raises the viewer alias %j", (role) => {
    for (const level of ["view", "bookkeeping", "full"]) {
      expect(capCompanyRoleAtLevel(role, level)).toBe("viewer");
    }
  });

  it("caps the ladder roles at the ceiling and never raises one", () => {
    expect(capCompanyRoleAtLevel("accountant", "view")).toBe("viewer");
    expect(capCompanyRoleAtLevel("accountant", "bookkeeping")).toBe("bookkeeper");
    expect(capCompanyRoleAtLevel("accountant", "full")).toBe("accountant");
    expect(capCompanyRoleAtLevel("bookkeeper", "view")).toBe("viewer");
    expect(capCompanyRoleAtLevel("bookkeeper", "full")).toBe("bookkeeper");
    expect(capCompanyRoleAtLevel("viewer", "full")).toBe("viewer");
  });

  it("drops approver and employee to viewer under a view ceiling, keeps them otherwise", () => {
    for (const role of ["approver", "employee"]) {
      expect(capCompanyRoleAtLevel(role, "view")).toBe("viewer");
      expect(capCompanyRoleAtLevel(role, "bookkeeping")).toBe(role);
      expect(capCompanyRoleAtLevel(role, "full")).toBe(role);
    }
  });
});
