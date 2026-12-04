import { describe, expect, it } from "vitest";
import { classifyVehicleBlock } from "../../scripts/ops/vehicle-vat-classify";

const acct = (accountName: string, category?: string) => ({ accountName, category });

describe("T-352 vehicle VAT audit classification", () => {
  it("flags the seeded Motor Vehicles asset account (old matched, new not)", () => {
    const r = classifyVehicleBlock({ ...acct("Motor Vehicles"), accountCode: "1250" });
    expect(r).toEqual({ oldMatched: true, newMatched: false, wronglyBlocked: true });
  });

  it("flags 'motor car' and 'Company Vehicle' style names the old rule caught", () => {
    expect(classifyVehicleBlock(acct("Motor Car Expenses")).wronglyBlocked).toBe(true);
    expect(classifyVehicleBlock(acct("Staff private car")).oldMatched).toBe(true);
  });

  it("does not flag vehicles described as personal use (still blocked now)", () => {
    for (const name of ["Motor vehicle personal", "Private vehicle", "Staff car personal use"]) {
      const r = classifyVehicleBlock(acct(name));
      expect(r.oldMatched).toBe(true);
      expect(r.newMatched).toBe(true);
      expect(r.wronglyBlocked).toBe(false);
    }
  });

  it("does not flag names the old rule never matched", () => {
    const r = classifyVehicleBlock(acct("Office Supplies", "stationery"));
    expect(r).toEqual({ oldMatched: false, newMatched: false, wronglyBlocked: false });
  });

  it("reads the category before the account name, like resolveRecovery", () => {
    // Entertainment category wins, so the vehicle account name is never consulted.
    expect(classifyVehicleBlock(acct("Motor Vehicles", "Entertainment")).oldMatched).toBe(false);
    // A vehicle category flags even when the account name is generic.
    expect(classifyVehicleBlock(acct("Repairs", "Motor vehicles")).wronglyBlocked).toBe(true);
  });

  it("does not flag when an explicit company rule governs the component", () => {
    const rules = [{ matchType: "account_code" as const, matchValue: "1250" }];
    const r = classifyVehicleBlock({ ...acct("Motor Vehicles"), accountCode: "1250" }, rules);
    expect(r.oldMatched).toBe(true);
    expect(r.wronglyBlocked).toBe(false);
  });

  it("treats car park / car hire as not personal-use on the new side only when old also matched", () => {
    // Old regex saw 'car' only after personal/private/motor; "Car hire" never matched either rule.
    expect(classifyVehicleBlock(acct("Car hire")).wronglyBlocked).toBe(false);
    // "Private car park" matched the old rule and is not a personal-use vehicle now.
    expect(classifyVehicleBlock(acct("Private car park")).wronglyBlocked).toBe(true);
  });
});
