import { describe, expect, it } from "vitest";
import { defaultLockType } from "@/pages/month-end/lockDefaults";

describe("T-391 lock dialog default", () => {
  const history = [
    { periodEnd: "2025-08-31", status: "locked", lockType: "hard" as const },
    { periodEnd: "2025-09-30T00:00:00.000Z", status: "locked", lockType: "hard" as const },
    { periodEnd: "2025-10-31", status: "open", lockType: "hard" as const },
    { periodEnd: "2025-11-30", status: "locked", lockType: "soft" as const },
  ];

  it("preselects the lock type the period is already locked with", () => {
    expect(defaultLockType(history, "2025-08-31")).toBe("hard");
    expect(defaultLockType(history, "2025-09-30")).toBe("hard");
    expect(defaultLockType(history, "2025-11-30")).toBe("soft");
  });

  it("falls back to soft for unlocked, unknown or not-yet-loaded periods", () => {
    expect(defaultLockType(history, "2025-10-31")).toBe("soft");
    expect(defaultLockType(history, "2026-01-31")).toBe("soft");
    expect(defaultLockType(undefined, "2025-08-31")).toBe("soft");
  });
});
