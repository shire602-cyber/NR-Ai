import { describe, expect, it } from "vitest";
import { ageBand, wouldRequeue } from "../../scripts/ops/email-cutover-report";

const MIN = 60;
const HOUR = 3600;

describe("email cutover report re-queue rule", () => {
  it("re-queues a sensitive row 30 min old that still has a body", () => {
    expect(
      wouldRequeue({
        category: "verification",
        sensitive: true,
        hasBody: true,
        ageSeconds: 30 * MIN,
      })
    ).toBe(true);
  });
  it("skips a sensitive row without a body", () => {
    expect(
      wouldRequeue({ category: "reset", sensitive: true, hasBody: false, ageSeconds: 5 * MIN })
    ).toBe(false);
  });
  it("skips a sensitive row older than 1h", () => {
    expect(
      wouldRequeue({ category: "otp", sensitive: true, hasBody: true, ageSeconds: 2 * HOUR })
    ).toBe(false);
  });
  it("never re-queues portal_invite", () => {
    expect(
      wouldRequeue({ category: "portal_invite", sensitive: false, hasBody: true, ageSeconds: MIN })
    ).toBe(false);
  });
  it("re-queues a non-sensitive row at 23h and skips it at 25h", () => {
    const base = { category: "notification", sensitive: false, hasBody: true };
    expect(wouldRequeue({ ...base, ageSeconds: 23 * HOUR })).toBe(true);
    expect(wouldRequeue({ ...base, ageSeconds: 25 * HOUR })).toBe(false);
  });
  it("bands ages", () => {
    expect(ageBand(10)).toBe("<1h");
    expect(ageBand(2 * HOUR)).toBe("1-24h");
    expect(ageBand(30 * HOUR)).toBe(">24h");
  });
});
