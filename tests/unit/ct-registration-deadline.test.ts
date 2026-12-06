import { describe, expect, it } from "vitest";
import { ctRegistrationDeadline } from "../../server/services/compliance-obligations.service";

describe("ctRegistrationDeadline (FTA Decision 3/2024)", () => {
  const table: Array<[string, string]> = [
    ["2022-01-15", "2024-05-31"],
    ["2022-02-28", "2024-05-31"],
    ["2022-03-01", "2024-06-30"],
    ["2022-04-30", "2024-06-30"],
    ["2022-05-10", "2024-07-31"],
    ["2022-06-10", "2024-08-31"],
    ["2022-07-10", "2024-09-30"],
    ["2022-08-10", "2024-10-31"],
    ["2022-09-10", "2024-10-31"],
    ["2022-10-10", "2024-11-30"],
    ["2022-11-10", "2024-11-30"],
    ["2022-12-31", "2024-12-31"],
    ["2024-02-29", "2024-05-31"],
    ["2024-03-01", "2024-06-01"],
    ["2025-02-01", "2025-05-01"],
    ["2025-11-30", "2026-02-28"],
  ];
  it.each(table)("incorporated %s -> %s", (inc, due) => {
    expect(ctRegistrationDeadline(inc)).toBe(due);
  });
});
