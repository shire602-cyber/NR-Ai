import { describe, expect, it } from "vitest";
import { parseVerifyUserArgs, refusalFor } from "../../scripts/ops/verify-user-lib";

describe("T-519 verify-user ops script", () => {
  it("requires --email", () => {
    expect(parseVerifyUserArgs([])).toEqual({ ok: false, error: "--email is required" });
    expect(parseVerifyUserArgs(["--email", "--set"]).ok).toBe(false);
  });

  it("defaults to read only", () => {
    const r = parseVerifyUserArgs(["--email", "a@b.ae"]);
    expect(r).toEqual({ ok: true, args: { email: "a@b.ae", set: false, confirm: "" } });
  });

  it("parses --set with --confirm", () => {
    const r = parseVerifyUserArgs(["--email", "a@b.ae", "--set", "--confirm", "a@b.ae"]);
    expect(r).toEqual({ ok: true, args: { email: "a@b.ae", set: true, confirm: "a@b.ae" } });
  });

  it("rejects --confirm without --set", () => {
    expect(parseVerifyUserArgs(["--email", "a@b.ae", "--confirm", "a@b.ae"]).ok).toBe(false);
  });

  it("refuses a missing user, an ambiguous match and a wrong or empty confirm", () => {
    const args = { email: "A@b.ae", confirm: "a@B.ae " };
    expect(refusalFor(args, 0)).toBe("USER_NOT_FOUND");
    expect(refusalFor(args, 2)).toBe("AMBIGUOUS_EMAIL");
    expect(refusalFor({ email: "a@b.ae", confirm: "other@b.ae" }, 1)).toBe("CONFIRMATION_MISMATCH");
    expect(refusalFor({ email: "a@b.ae", confirm: "" }, 1)).toBe("CONFIRMATION_MISMATCH");
    expect(refusalFor(args, 1)).toBeNull();
  });
});
