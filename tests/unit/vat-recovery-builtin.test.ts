import { describe, expect, it } from "vitest";
import { resolveRecovery, type RecoveryRule } from "../../server/tax/vat-recovery";

// T-347: Art. 53 blocks input VAT only on vehicles available for personal use.
describe("built-in VAT recovery (motor vehicles)", () => {
  it("keeps a plain Motor Vehicles account fully recoverable", () => {
    expect(resolveRecovery({ accountName: "Motor Vehicles" }, []).percent).toBe(100);
    expect(
      resolveRecovery({ accountCode: "1250", accountName: "Motor Vehicles" }, []).percent
    ).toBe(100);
    expect(resolveRecovery({ accountName: "Motor Vehicle Expenses" }, []).percent).toBe(100);
  });

  it("blocks vehicles available for personal use", () => {
    expect(resolveRecovery({ accountName: "Staff car - personal use" }, []).percent).toBe(0);
    expect(resolveRecovery({ accountName: "Private vehicle" }, []).percent).toBe(0);
    expect(resolveRecovery({ accountName: "Personal vehicle" }, []).percent).toBe(0);
    expect(resolveRecovery({ category: "motor vehicle personal" }, []).percent).toBe(0);
  });

  it.each([
    "Car park - private",
    "Vehicle hire for private event",
    "Car rental - Private Ltd",
    "Vehicle insurance - Private Ltd",
    "Vehicles - not for private use",
    "Private car park",
    "Private car parking",
  ])("does not block non personal-use name %s", (accountName) => {
    expect(resolveRecovery({ accountName }, []).percent).toBe(100);
  });

  it.each([
    "Staff car - personal use",
    "Private vehicle",
    "Personal vehicle",
    "Motor vehicles - personal use",
    "personal-use vehicle",
    "Personal use of company car",
  ])("blocks personal-use name %s", (accountName) => {
    expect(resolveRecovery({ accountName }, []).percent).toBe(0);
  });

  it("still blocks entertainment", () => {
    expect(resolveRecovery({ accountName: "Client entertainment" }, []).percent).toBe(0);
  });

  it("lets a company rule win over built-ins", () => {
    const rules: RecoveryRule[] = [
      { matchType: "account_code", matchValue: "1250", recoverablePercent: 0, label: "Company" },
    ];
    expect(
      resolveRecovery({ accountCode: "1250", accountName: "Motor Vehicles" }, rules).percent
    ).toBe(0);
  });
});
