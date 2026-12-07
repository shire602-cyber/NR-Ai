/**
 * Stripe payouts adapter (W5-B, R19-03, R19-14). Uses the merchant's own
 * Stripe secret or restricted key (read access to balance transactions).
 * Connect verifies the key with GET /v1/balance; sync imports balance
 * transactions (charges, refunds, fees, payouts) as bank-style rows on a
 * "Stripe balance" bank account so they reconcile like any bank line.
 * Idempotent by balance-transaction id.
 */
import { pq, type Queryable } from "../connectors/pq";
import { ecommerceHttp } from "./http";
import { PlatformAuthError, PlatformError, type AdapterContext, type SyncCounts } from "./types";

const API = "https://api.stripe.com/v1";

/**
 * Currencies Stripe expresses without minor units. UGX is deliberately absent
 * (T-606): Stripe documents it (like ISK) as a zero-decimal currency that the
 * API still expresses with two decimals, i.e. balance-transaction amounts are
 * 100x the whole-shilling value (amount=500 is UGX 5). Treating it as
 * zero-decimal here would overstate every UGX line by 100x.
 */
const ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

/** Currencies Stripe expresses in thousandths (amount=10000 is 10.000). */
const THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);

/**
 * Stripe minor units as signed integer hundredths (the numeric(15,2) column
 * scale). Three-decimal currencies are divided by 10 and rounded half away from
 * zero (the same rule as shared/money.ts roundHalfUp); zero-decimal currencies
 * are whole units, so x100.
 */
function toCents(amount: number, currency: string): number {
  const cur = currency.toUpperCase();
  if (ZERO_DECIMAL.has(cur)) return Math.trunc(amount) * 100;
  const abs = Math.abs(Math.trunc(amount));
  const cents = THREE_DECIMAL.has(cur) ? Math.floor((abs + 5) / 10) : abs;
  return amount < 0 ? -cents : cents;
}

function formatCents(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/**
 * Stripe minor units to a major-unit string for the numeric(15,2) money
 * columns. Zero-decimal currencies are whole units already.
 */
export function minorToMajor(amount: number, currency: string): string {
  if (ZERO_DECIMAL.has(currency.toUpperCase())) return String(Math.trunc(amount));
  return formatCents(toCents(amount, currency));
}

/**
 * The fee bank line, derived as round(net) - round(amount) so the amount line
 * plus the fee line always equals the rounded net (three-decimal currencies
 * round each figure on its own). null when it rounds to 0.00.
 */
export function feeLineAmount(bt: Pick<BalanceTransaction, "amount" | "net" | "currency">) {
  const cents = toCents(bt.net, bt.currency) - toCents(bt.amount, bt.currency);
  return cents === 0 ? null : formatCents(cents);
}

async function stripeGet(key: string, path: string) {
  const res = await ecommerceHttp()(`${API}${path}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  if (res.status === 401 || res.status === 403) {
    throw new PlatformAuthError("Stripe rejected the API key");
  }
  if (res.status < 200 || res.status >= 300) {
    throw new PlatformError(`Stripe API returned HTTP ${res.status}`);
  }
  return res;
}

export async function verifyStripeKey(key: string): Promise<{ name: string }> {
  if (!/^(sk|rk)_(live|test)_[A-Za-z0-9]{8,}$/.test(key)) {
    throw new PlatformAuthError("Not a Stripe secret or restricted key");
  }
  const res = await stripeGet(key, "/balance");
  const livemode = (res.body as { livemode?: boolean })?.livemode;
  if (typeof livemode !== "boolean") throw new PlatformError("Unexpected Stripe balance response");
  return { name: livemode ? "Stripe (live)" : "Stripe (test mode)" };
}

interface BalanceTransaction {
  id: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
  type: string;
  created: number;
  description?: string | null;
  status?: string;
  source?: string | null;
}

/**
 * The Stripe balance bank account of THIS integration and currency (T-655).
 * Keyed on the integration id, stored in bank_accounts.account_number as
 * `stripe:<integrationId>`, so a test and a live integration (or a bank
 * account the user created and named "Stripe") never share an account. The
 * lookup never adopts a row without that key. Tenant-scoped on company_id.
 */
export async function stripeBankAccount(
  tx: Queryable,
  companyId: string,
  integrationId: string,
  currency: string,
  label: string
): Promise<string> {
  const key = `stripe:${integrationId}`;
  // Serialise concurrent creators for the same integration + currency.
  await pq(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${key}:${currency}`], tx);
  const found = await pq<{ id: string }>(
    `SELECT id FROM bank_accounts WHERE company_id = $1 AND account_number = $2 AND currency = $3 LIMIT 1`,
    [companyId, key, currency],
    tx
  );
  if (found.rows[0]) return found.rows[0].id;
  const created = await pq<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, account_number, currency, is_active, opening_balance)
          VALUES ($1, $2, 'Stripe', $3, $4, true, 0) RETURNING id`,
    [companyId, `${label} balance (${currency})`, key, currency],
    tx
  );
  return created.rows[0].id;
}

async function insertBankLine(
  tx: Queryable,
  companyId: string,
  bankAccountId: string,
  externalId: string,
  date: Date,
  description: string,
  amount: string
): Promise<string> {
  const { rows } = await pq<{ id: string }>(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, transaction_date, description, amount, reference,
        import_source, external_id, is_reconciled, match_status)
     VALUES ($1, $2, $3, $4, $5, $6, 'stripe', $6, false, 'unmatched') RETURNING id`,
    [companyId, bankAccountId, date, description.slice(0, 500), amount, externalId],
    tx
  );
  return rows[0].id;
}

/** Resume cursor (T-605): last fully processed balance transaction id, kept in integration.settings. */
const CURSOR_KEY = "stripeSyncCursor";

function parseSettings(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function saveCursor(
  ctx: AdapterContext,
  settings: Record<string, unknown>,
  cursor: string | null
): Promise<void> {
  if (cursor) settings[CURSOR_KEY] = cursor;
  else delete settings[CURSOR_KEY];
  await pq(`UPDATE ecommerce_integrations SET settings = $1 WHERE id = $2 AND company_id = $3`, [
    Object.keys(settings).length ? JSON.stringify(settings) : null,
    ctx.integration.id,
    ctx.companyId,
  ]);
}

/** Safety cap: 500 pages x 100 = 50,000 balance transactions per run. */
export const MAX_SYNC_PAGES = 500;

export async function syncStripePayouts(ctx: AdapterContext): Promise<SyncCounts> {
  const counts: SyncCounts = { imported: 0, skipped: 0, documents: 0, pending: 0 };
  const key = ctx.credentials.apiKey!;
  const since = ctx.integration.lastSyncAt
    ? `&created[gte]=${Math.floor(new Date(ctx.integration.lastSyncAt).getTime() / 1000) - 3600}`
    : "";
  const settings = parseSettings(ctx.integration.settings);
  const resumeFrom =
    typeof settings[CURSOR_KEY] === "string" ? (settings[CURSOR_KEY] as string) : "";
  let cursor = resumeFrom ? `&starting_after=${encodeURIComponent(resumeFrom)}` : "";
  const label = ctx.integration.externalAccountName || "Stripe";
  for (let page = 0; ; page++) {
    if (page >= MAX_SYNC_PAGES) {
      // The cursor of the last finished page is already saved, so the next
      // sync resumes there instead of re-reading from the newest transaction.
      throw new PlatformError(
        `Stripe returned more than ${MAX_SYNC_PAGES} pages of balance transactions; progress was saved and the next sync continues where this one stopped.`
      );
    }
    await ctx.heartbeat();
    const res = await stripeGet(key, `/balance_transactions?limit=100${since}${cursor}`);
    const body = res.body as { data?: BalanceTransaction[]; has_more?: boolean };
    const data = body?.data ?? [];
    for (const bt of data) {
      const currency = bt.currency.toUpperCase();
      const date = new Date(bt.created * 1000);
      // Ecommerce row, bank account, bank line(s) and the link commit together
      // or not at all, so a failure cannot leave a row that is never retried.
      const imported = await ctx.transaction(async (tx) => {
        const inserted = await ctx.recordTransaction(
          {
            externalId: bt.id,
            transactionType: bt.type,
            amount: minorToMajor(bt.amount, currency),
            currency,
            description: bt.description || `Stripe ${bt.type}`,
            status: bt.status ?? "available",
            transactionDate: date.toISOString(),
            platformFees: minorToMajor(bt.fee, currency),
            netAmount: minorToMajor(bt.net, currency),
            metadata: { source: bt.source ?? null, type: bt.type },
          },
          tx
        );
        if (!inserted) return false;
        const accountId = await stripeBankAccount(
          tx,
          ctx.companyId,
          ctx.integration.id,
          currency,
          label
        );
        const lineId = await insertBankLine(
          tx,
          ctx.companyId,
          accountId,
          bt.id,
          date,
          `Stripe ${bt.type}${bt.description ? `: ${bt.description}` : ""}`,
          minorToMajor(bt.amount, currency)
        );
        await ctx.linkBankTransaction(bt.id, lineId, tx);
        const fee = feeLineAmount({ amount: bt.amount, net: bt.net, currency });
        if (fee) {
          await insertBankLine(
            tx,
            ctx.companyId,
            accountId,
            `${bt.id}:fee`,
            date,
            `Stripe fee for ${bt.id}`,
            fee
          );
        }
        return true;
      });
      if (!imported) {
        counts.skipped++;
        continue;
      }
      counts.imported++;
      counts.documents++;
    }
    const more = !!body?.has_more && data.length > 0;
    if (more) {
      const last = data[data.length - 1].id;
      cursor = `&starting_after=${encodeURIComponent(last)}`;
      await saveCursor(ctx, settings, last);
    } else {
      if (resumeFrom || settings[CURSOR_KEY]) await saveCursor(ctx, settings, null);
      break;
    }
  }
  return counts;
}
