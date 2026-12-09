import type { IncomeAccountOption } from "./LineIncomeAccountPicker";

/**
 * Income accounts that carry a VAT treatment (zero-rated 4060, exempt 4070, out of scope 4035):
 * those lines keep their account, so they are not offered for a standard-rated line.
 */
const VAT_TREATMENT_CODES = new Set(["4030", "4035", "4060", "4070"]);

/** The income accounts a standard-rated invoice line can post to. */
export function lineIncomeAccounts<T extends IncomeAccountOption>(accounts: T[]): T[] {
  return accounts
    .filter(
      (a) =>
        a.type === "income" &&
        a.isActive !== false &&
        a.isArchived !== true &&
        !VAT_TREATMENT_CODES.has(a.code)
    )
    .sort((a, b) => a.code.localeCompare(b.code));
}
