/** Chart-of-accounts display name: the Arabic name in Arabic mode when one exists. */
export function accountDisplayName(
  account:
    | { nameEn?: string | null; nameAr?: string | null; name?: string | null }
    | null
    | undefined,
  locale: string
): string {
  if (!account) return "";
  if (locale === "ar" && account.nameAr) return account.nameAr;
  return account.nameEn || account.name || "";
}

/**
 * `translate` attribute for an account name: "no" only when the account is known to be
 * user-created (`isSystemAccount === false`). System accounts stay translatable so a missing
 * Arabic name is still caught by the Arabic runtime gate.
 */
export function accountNameTranslate(
  account: { isSystemAccount?: boolean | null } | null | undefined
): "no" | undefined {
  return account?.isSystemAccount === false ? "no" : undefined;
}
