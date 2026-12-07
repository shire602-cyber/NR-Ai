import { apiRequest } from "@/lib/queryClient";

/**
 * T-732: the bank page reads its lines one page at a time (filters run in SQL on the server), so
 * the browser never holds a company's whole bank history. Every key here sits under
 * ["/api/companies", companyId, "bank-statements"], so the page's prefix invalidation still
 * refreshes them. The data shape is `{ rows, total }`; the bare-array key
 * [..., "transactions"] (read by other screens) is a different cache entry and is never patched.
 */
export const BANK_PAGE_SIZE = 50;
/** The transfer picker offers at most this many candidate lines of the other account. */
export const COUNTERPART_LIMIT = 100;

export interface BankLinesPage<T> {
  rows: T[];
  total: number;
}

export interface BankLinesFilter {
  bankAccountId: string;
  showReconciled: boolean;
  search: string;
  page: number;
}

const prefix = (companyId: string | null | undefined) =>
  ["/api/companies", companyId, "bank-statements", "transactions"] as const;

export const bankLinesKey = (companyId: string | null | undefined, f: BankLinesFilter) =>
  [
    ...prefix(companyId),
    "page",
    f.bankAccountId || "all",
    f.showReconciled ? "all" : "open",
    f.search,
    f.page,
  ] as const;

export function bankLinesUrl(companyId: string, f: BankLinesFilter): string {
  const params = new URLSearchParams();
  params.set("limit", String(BANK_PAGE_SIZE));
  params.set("offset", String(f.page * BANK_PAGE_SIZE));
  if (f.bankAccountId) params.set("bankAccountId", f.bankAccountId);
  if (!f.showReconciled) params.set("reconciled", "false");
  if (f.search) params.set("search", f.search);
  return `/api/companies/${companyId}/bank-statements/transactions?${params}`;
}

/** Transfer candidates: unreconciled lines of the other account, on the opposite side. */
export const counterpartsKey = (
  companyId: string | null | undefined,
  otherAccount: string,
  direction: "credit" | "debit",
  absAmount: string,
  window?: CounterpartWindow,
  offset = 0
) =>
  [
    ...prefix(companyId),
    "cp",
    otherAccount,
    direction,
    absAmount,
    ...(window ? [window.from, window.to] : []),
    ...(offset > 0 ? [offset] : []),
  ] as const;

/** Cross-currency candidates are limited to this many days either side of the line's date. */
export const COUNTERPART_WINDOW_DAYS = 30;
export interface CounterpartWindow {
  from: string;
  to: string;
}

/** `date` (YYYY-MM-DD or an ISO timestamp) +/- COUNTERPART_WINDOW_DAYS, as YYYY-MM-DD. */
export function counterpartWindow(date: string): CounterpartWindow {
  const base = new Date(`${date.slice(0, 10)}T00:00:00Z`).getTime();
  const day = 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return {
    from: iso(base - COUNTERPART_WINDOW_DAYS * day),
    to: iso(base + COUNTERPART_WINDOW_DAYS * day),
  };
}

export function counterpartsUrl(
  companyId: string,
  otherAccount: string,
  direction: "credit" | "debit",
  absAmount: string,
  window?: CounterpartWindow,
  offset = 0
): string {
  const params = new URLSearchParams({
    bankAccountId: otherAccount,
    reconciled: "false",
    direction,
    limit: String(COUNTERPART_LIMIT),
  });
  if (offset > 0) params.set("offset", String(offset));
  if (absAmount) params.set("absAmount", absAmount);
  if (window) {
    params.set("from", window.from);
    params.set("to", window.to);
  }
  return `/api/companies/${companyId}/bank-statements/transactions?${params}`;
}

/** One GET of a paged line list; the total comes from X-Total-Count (the row count without it). */
export async function fetchBankLines<T>(
  url: string,
  signal?: AbortSignal
): Promise<BankLinesPage<T>> {
  const seen: { total: string | null } = { total: null };
  const rows: T[] = await apiRequest("GET", url, undefined, undefined, {
    signal,
    onResponseHeaders: (h) => {
      seen.total = h.get("X-Total-Count");
    },
  });
  const parsed = seen.total === null ? NaN : Number(seen.total);
  return { rows, total: Number.isFinite(parsed) ? parsed : rows.length };
}

/** Cache keys holding line pages or counterpart lists (the shapes optimistic writes patch). */
export const isBankLinesKey = (companyId: string | null | undefined) => (key: readonly unknown[]) =>
  key.length > 4 &&
  key[0] === "/api/companies" &&
  key[1] === companyId &&
  key[2] === "bank-statements" &&
  key[3] === "transactions" &&
  (key[4] === "page" || key[4] === "cp");
