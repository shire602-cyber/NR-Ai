import { describe, expect, it } from "vitest";
import { accountNameTranslate } from "../../client/src/lib/account-name";

describe("accountNameTranslate", () => {
  it("exempts only known user-created accounts", () => {
    expect(accountNameTranslate({ isSystemAccount: false })).toBe("no");
    expect(accountNameTranslate({ isSystemAccount: true })).toBeUndefined();
    expect(accountNameTranslate({})).toBeUndefined();
    expect(accountNameTranslate(null)).toBeUndefined();
  });
});
