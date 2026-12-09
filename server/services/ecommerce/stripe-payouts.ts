/**
 * Stripe payouts adapter (W5-B, R19-03, R19-14). Uses the merchant's own
 * Stripe secret or restricted key (read access to balance transactions).
 * Connect verifies the key with GET /v1/balance; sync imports balance
 * transactions (charges, refunds, fees, payouts) as bank-style rows on a
 * "Stripe balance" bank account so they reconcile like any bank line.
 * Idempotent by balance-transaction id.
 */
import { pq, type Queryable } from "../connectors/pq";
import { decryptSecret } from "../secret-vault";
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

/** A non-auth Stripe HTTP failure; keeps the status so a rejected resume cursor can be told apart. */
class StripeHttpError extends PlatformError {
  constructor(readonly status: number) {
    super(`Stripe API returned HTTP ${status}`);
  }
}

async function stripeGet(key: string, path: string) {
  const res = await ecommerceHttp()(`${API}${path}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  if (res.status === 401 || res.status === 403) {
    throw new PlatformAuthError("Stripe rejected the API key");
  }
  if (res.status < 200 || res.status >= 300) {
    throw new StripeHttpError(res.status);
  }
  return res;
}

/** Whether the key addresses live or test data, as reported by Stripe's /balance (not guessed from the key prefix). */
async function fetchLivemode(key: string): Promise<boolean> {
  const res = await stripeGet(key, "/balance");
  const livemode = (res.body as { livemode?: boolean })?.livemode;
  if (typeof livemode !== "boolean") throw new PlatformError("Unexpected Stripe balance response");
  return livemode;
}

/**
 * The connected Stripe account id (acct_...) from /v1/account (T-784).
 * null only for a DEFINITE "this key cannot read it" answer (401/403, or another
 * client error other than 408/429): the caller then falls back to the id stored
 * on the integration, or the mode-only key. A transient failure (5xx, 429, 408,
 * network) is rethrown so the sync fails and retries instead of silently
 * switching bank account keys and splitting history.
 */
async function fetchAccountId(key: string): Promise<string | null> {
  try {
    const res = await stripeGet(key, "/account");
    const id = (res.body as { id?: unknown })?.id;
    return typeof id === "string" && /^acct_[A-Za-z0-9]+$/.test(id) ? id : null;
  } catch (err) {
    if (err instanceof PlatformAuthError) return null;
    if (
      err instanceof StripeHttpError &&
      err.status >= 400 &&
      err.status < 500 &&
      err.status !== 408 &&
      err.status !== 429
    ) {
      return null;
    }
    throw err;
  }
}

export async function verifyStripeKey(key: string): Promise<{ name: string; livemode: boolean }> {
  if (!/^(sk|rk)_(live|test)_[A-Za-z0-9]{8,}$/.test(key)) {
    throw new PlatformAuthError("Not a Stripe secret or restricted key");
  }
  const livemode = await fetchLivemode(key);
  return { name: livemode ? "Stripe (live)" : "Stripe (test mode)", livemode };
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
 * Keyed on the integration id, the Stripe mode and (when /v1/account is
 * readable, T-784) the connected Stripe account id, stored in the dedicated
 * bank_accounts.provider_account_key as `stripe:<integrationId>:<live|test>[:<acct_id>]`
 * (T-743; never in the user-editable account_number), so a bank account the
 * user created and named "Stripe" is never adopted and test and live keys on
 * one integration row (a reconnect) get separate accounts. Tenant-scoped on
 * company_id; a partial unique index (company, key, currency) backs it.
 *
 * Adoption order: the exact mode key; the legacy mode-less key
 * `stripe:<integrationId>` (written by the earlier version, rewritten to the
 * mode key of the current sync); accounts created before any key existed
 * (account_number NULL, bank_name 'Stripe'), adopted only when one of this
 * integration's own imported lines sits on them. Each adoption is stamped in
 * the same advisory-locked transaction so balances do not split.
 */
export async function stripeBankAccount(
  tx: Queryable,
  companyId: string,
  integrationId: string,
  currency: string,
  label: string,
  livemode: boolean,
  stripeAccountId: string | null = null,
  allowModeKeyAdoption = true
): Promise<string> {
  const legacyKey = `stripe:${integrationId}`;
  const modeKey = `${legacyKey}:${livemode ? "live" : "test"}`;
  // T-784: when the connected Stripe account is known the key includes it, so
  // reconnecting the integration to another Stripe account starts a new bank
  // account. The first sync of an account adopts the mode-only key (below).
  const key = stripeAccountId ? `${modeKey}:${stripeAccountId}` : modeKey;
  // Serialise concurrent creators (and the legacy rewrite) for the same integration + currency.
  await pq(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${legacyKey}:${currency}`], tx);
  const found = await pq<{ id: string }>(
    `SELECT id FROM bank_accounts WHERE company_id = $1 AND provider_account_key = $2 AND currency = $3 LIMIT 1`,
    [companyId, key, currency],
    tx
  );
  if (found.rows[0]) return found.rows[0].id;
  // Adopt the mode-only account only with provenance: no account-keyed row exists
  // yet for this integration/mode/currency, and the integration was not
  // reconnected (allowModeKeyAdoption false) since the mode-only lines were imported.
  // The two older adoption steps (legacy mode-less key, unkeyed "Stripe" account)
  // follow the same gate.
  const keyed = await pq<{ id: string }>(
    `SELECT id FROM bank_accounts WHERE company_id = $1 AND currency = $2
        AND provider_account_key LIKE $3 LIMIT 1`,
    [companyId, currency, `${modeKey}:acct\\_%`],
    tx
  );
  const mayAdopt = allowModeKeyAdoption && !keyed.rows[0];
  if (stripeAccountId && mayAdopt) {
    const modeKeyed = await pq<{ id: string }>(
      `UPDATE bank_accounts SET provider_account_key = $1, updated_at = now()
        WHERE company_id = $2 AND provider_account_key = $3 AND currency = $4
        RETURNING id`,
      [key, companyId, modeKey, currency],
      tx
    );
    if (modeKeyed.rows[0]) return modeKeyed.rows[0].id;
  }
  const legacyKeyed = mayAdopt
    ? await pq<{ id: string }>(
        `UPDATE bank_accounts SET provider_account_key = $1, updated_at = now()
          WHERE company_id = $2 AND provider_account_key = $3 AND currency = $4
          RETURNING id`,
        [key, companyId, legacyKey, currency],
        tx
      )
    : null;
  if (legacyKeyed?.rows[0]) return legacyKeyed.rows[0].id;
  const legacy = await pq<{ id: string }>(
    `SELECT ba.id FROM bank_accounts ba
      WHERE ba.company_id = $1 AND ba.account_number IS NULL AND ba.provider_account_key IS NULL
        AND ba.bank_name = 'Stripe'
        AND ba.currency = $2
        AND $4::boolean
        AND EXISTS (
          SELECT 1 FROM bank_transactions bt
            JOIN ecommerce_transactions et ON et.bank_transaction_id = bt.id
           WHERE bt.bank_statement_account_id = ba.id AND bt.company_id = $1
             AND bt.import_source = 'stripe'
             AND et.integration_id = $3 AND et.company_id = $1)
      ORDER BY ba.created_at LIMIT 1`,
    [companyId, currency, integrationId, mayAdopt],
    tx
  );
  if (legacy.rows[0]) {
    await pq(
      `UPDATE bank_accounts SET provider_account_key = $1, updated_at = now()
        WHERE id = $2 AND company_id = $3 AND provider_account_key IS NULL`,
      [key, legacy.rows[0].id, companyId],
      tx
    );
    return legacy.rows[0].id;
  }
  const created = await pq<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, provider_account_key, currency, is_active, opening_balance)
          VALUES ($1, $2, 'Stripe', $3, $4, true, 0)
     ON CONFLICT DO NOTHING RETURNING id`,
    [companyId, `${label} balance (${currency})`, key, currency],
    tx
  );
  if (created.rows[0]) return created.rows[0].id;
  // A concurrent creator won the unique index: use its row.
  const raced = await pq<{ id: string }>(
    `SELECT id FROM bank_accounts WHERE company_id = $1 AND provider_account_key = $2 AND currency = $3 LIMIT 1`,
    [companyId, key, currency],
    tx
  );
  return raced.rows[0].id;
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

/**
 * Resume state (T-605, T-747), kept in integration.settings. Stripe lists
 * newest first, so an interrupted run leaves two pieces of work:
 *
 *  - tail cursor `stripeSyncCursor` { after, startedAt }: the older part still
 *    to read, from `after` down; `startedAt` is when the interrupted run began.
 *  - head cursor `stripeHeadCursor` { after, gteUnix, startedAt, watermark }:
 *    everything that arrived since that run began (created[gte] = gteUnix),
 *    read newest to oldest and resumable on its own, so a head pass longer
 *    than one run's page cap is never re-read from the top. `startedAt` stays
 *    the original interrupted run's start; `watermark` is when the head pass
 *    first started.
 *
 * Invariant: every transaction created since the oldest unsynced point is
 * eventually read (tail: older than the interrupted run; head: from
 * startedAt-1h up to the moment the head pass started), and lastSyncAt only
 * advances when both cursors are clear. When a head pass spans several runs,
 * the run that finishes it reports `syncedThrough` = watermark (not its own
 * start), because anything created after the head pass began is newer than
 * its first page and is picked up by the next sync's lastSyncAt window.
 */
export const CURSOR_KEY = "stripeSyncCursor";
export const HEAD_CURSOR_KEY = "stripeHeadCursor";
/** Connected Stripe account id resolved from /v1/account (T-784); cleared when the key changes. */
export const ACCOUNT_ID_KEY = "stripeAccountId";
/** Set when the key changed: mode-only bank accounts then belong to the old key and are never adopted. */
export const NO_ADOPT_KEY = "stripeNoModeKeyAdoption";

interface ResumeCursor {
  after: string;
  startedAt: number;
}

interface HeadCursor {
  /** null until the first head page has been read. */
  after: string | null;
  gteUnix: number;
  startedAt: number;
  watermark: number;
}

function parseSettings(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readCursor(raw: string | null | undefined): ResumeCursor | null {
  const v = parseSettings(raw)[CURSOR_KEY] as Partial<ResumeCursor> | undefined;
  return v && typeof v.after === "string" && v.after && Number.isFinite(v.startedAt)
    ? { after: v.after, startedAt: v.startedAt as number }
    : null;
}

function readHeadCursor(raw: string | null | undefined): HeadCursor | null {
  const v = parseSettings(raw)[HEAD_CURSOR_KEY] as Partial<HeadCursor> | undefined;
  if (!v || !Number.isFinite(v.gteUnix) || !Number.isFinite(v.startedAt)) return null;
  if (v.after !== null && (typeof v.after !== "string" || !v.after)) return null;
  return {
    after: v.after ?? null,
    gteUnix: v.gteUnix as number,
    startedAt: v.startedAt as number,
    watermark: Number.isFinite(v.watermark) ? (v.watermark as number) : (v.startedAt as number),
  };
}

/** `settings` JSON with both Stripe cursors removed (new credentials: the old position means nothing). */
export function withoutStripeCursors(raw: string | null | undefined): string | null {
  const parsed = parseSettings(raw);
  delete parsed[CURSOR_KEY];
  delete parsed[HEAD_CURSOR_KEY];
  delete parsed[ACCOUNT_ID_KEY];
  parsed[NO_ADOPT_KEY] = true;
  return Object.keys(parsed).length ? JSON.stringify(parsed) : null;
}

/**
 * The connected account id for this sync: the live /v1/account answer, persisted
 * on the integration (so a later transient failure reuses it), else the stored id
 * when the key is definitely unreadable, else null.
 */
async function resolveAccountId(ctx: AdapterContext, key: string): Promise<string | null> {
  const stored = parseSettings(ctx.integration.settings)[ACCOUNT_ID_KEY];
  const storedId = typeof stored === "string" ? stored : null;
  let fresh: string | null;
  try {
    fresh = await fetchAccountId(key);
  } catch (err) {
    if (storedId) return storedId; // transient failure: keep the known account
    throw err; // no known account: fail the sync so it retries
  }
  if (!fresh) return storedId;
  if (fresh !== storedId) {
    await ctx.transaction(async (tx) => {
      const cur = await pq<{ settings: string | null; api_key?: string | null }>(
        `SELECT settings, api_key FROM ecommerce_integrations WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [ctx.integration.id, ctx.companyId],
        tx
      );
      if (!cur.rows[0]) return;
      // Key replaced since this sync started: the id belongs to the old key.
      if ((cur.rows[0].api_key ?? null) !== (ctx.integration.apiKey ?? null)) return;
      const settings = parseSettings(cur.rows[0].settings);
      settings[ACCOUNT_ID_KEY] = fresh;
      await pq(
        `UPDATE ecommerce_integrations SET settings = $1 WHERE id = $2 AND company_id = $3`,
        [JSON.stringify(settings), ctx.integration.id, ctx.companyId],
        tx
      );
    });
  }
  return fresh;
}

interface SyncState {
  tail: ResumeCursor | null;
  head: HeadCursor | null;
}

/** Re-read the settings row under a lock and change only the two cursor keys. */
async function saveState(ctx: AdapterContext, next: SyncState): Promise<void> {
  await ctx.transaction(async (tx) => {
    const cur = await pq<{ settings: string | null; api_key?: string | null }>(
      `SELECT settings, api_key FROM ecommerce_integrations WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [ctx.integration.id, ctx.companyId],
      tx
    );
    if (!cur.rows[0]) return;
    // The key was replaced since this sync started (a reconnect reset the cursors for
    // the new account): this run's position belongs to the old one, so do not write it.
    // Same ciphertext, or (after a vault re-encrypt, which only changes the random IV)
    // the same decrypted key, means no reconnect happened.
    const storedKey = cur.rows[0].api_key ?? null;
    if (storedKey !== (ctx.integration.apiKey ?? null)) {
      let sameKey = false;
      try {
        sameKey = decryptSecret(storedKey) === (ctx.credentials.apiKey ?? null);
      } catch {
        sameKey = false;
      }
      if (!sameKey) return;
    }
    const settings = parseSettings(cur.rows[0].settings);
    if (next.tail) settings[CURSOR_KEY] = next.tail;
    else delete settings[CURSOR_KEY];
    if (next.head) settings[HEAD_CURSOR_KEY] = next.head;
    else delete settings[HEAD_CURSOR_KEY];
    await pq(
      `UPDATE ecommerce_integrations SET settings = $1 WHERE id = $2 AND company_id = $3`,
      [
        Object.keys(settings).length ? JSON.stringify(settings) : null,
        ctx.integration.id,
        ctx.companyId,
      ],
      tx
    );
  });
}

/** Safety cap: 500 pages x 100 = 50,000 balance transactions per run. */
export const MAX_SYNC_PAGES = 500;

/** The saved resume cursor was rejected by Stripe (another account, mode or a deleted object). */
class StaleCursorError extends Error {}

interface RunEnv {
  ctx: AdapterContext;
  key: string;
  label: string;
  livemode: boolean;
  /** Connected Stripe account id, null when the key cannot read /account. */
  stripeAccountId: string | null;
  /** False after a reconnect: older mode-only accounts belong to the previous key. */
  allowModeKeyAdoption: boolean;
  state: { pages: number };
  counts: SyncCounts;
}

async function importOne(env: RunEnv, bt: BalanceTransaction): Promise<boolean> {
  const { ctx, label, livemode, stripeAccountId, allowModeKeyAdoption } = env;
  const currency = bt.currency.toUpperCase();
  const date = new Date(bt.created * 1000);
  // Ecommerce row, bank account, bank line(s) and the link commit together
  // or not at all, so a failure cannot leave a row that is never retried.
  return ctx.transaction(async (tx) => {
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
      label,
      livemode,
      stripeAccountId,
      allowModeKeyAdoption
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
}

/** Page through balance transactions newest to oldest from `startAfter`, importing each once. */
async function pagePass(
  env: RunEnv,
  query: string,
  startAfter: string | null,
  onProgress?: (lastId: string) => Promise<void>
): Promise<void> {
  const { ctx, key, state, counts } = env;
  let after = startAfter;
  for (;;) {
    if (state.pages >= MAX_SYNC_PAGES) {
      // The cursor of the last finished page is already saved (the tail or the
      // head cursor, whichever pass this is), so the next sync resumes there.
      throw new PlatformError(
        `Stripe returned more than ${MAX_SYNC_PAGES} pages of balance transactions; progress was saved and the next sync continues where this one stopped.`
      );
    }
    state.pages++;
    await ctx.heartbeat();
    const cursor = after ? `&starting_after=${encodeURIComponent(after)}` : "";
    let res;
    try {
      res = await stripeGet(key, `/balance_transactions?limit=100${query}${cursor}`);
    } catch (err) {
      // A 4xx on the very first request that carries the saved cursor means
      // Stripe no longer knows it: the caller drops it and restarts at the head.
      if (
        startAfter &&
        after === startAfter &&
        err instanceof StripeHttpError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 429
      ) {
        throw new StaleCursorError();
      }
      throw err;
    }
    const body = res.body as { data?: BalanceTransaction[]; has_more?: boolean };
    const data = body?.data ?? [];
    for (const bt of data) {
      if (await importOne(env, bt)) {
        counts.imported++;
        counts.documents++;
      } else {
        counts.skipped++;
      }
    }
    if (!body?.has_more || !data.length) return;
    after = data[data.length - 1].id;
    if (onProgress) await onProgress(after);
  }
}

export async function syncStripePayouts(ctx: AdapterContext): Promise<SyncCounts> {
  const counts: SyncCounts = { imported: 0, skipped: 0, documents: 0, pending: 0 };
  const key = ctx.credentials.apiKey!;
  const since = ctx.integration.lastSyncAt
    ? `&created[gte]=${Math.floor(new Date(ctx.integration.lastSyncAt).getTime() / 1000) - 3600}`
    : "";
  const runStart = Date.now();
  const env: RunEnv = {
    ctx,
    key,
    label: ctx.integration.externalAccountName || "Stripe",
    // From Stripe itself, so test and live data never share a bank account.
    livemode: await fetchLivemode(key),
    stripeAccountId: await resolveAccountId(ctx, key),
    allowModeKeyAdoption: !parseSettings(ctx.integration.settings)[NO_ADOPT_KEY],
    state: { pages: 0 },
    counts,
  };
  const tail = readCursor(ctx.integration.settings);
  const savedHead = readHeadCursor(ctx.integration.settings);

  if (tail || savedHead) {
    try {
      let head = savedHead;
      if (tail) {
        // Older tail first, from where the interrupted run stopped...
        await pagePass(env, since, tail.after, (last) =>
          saveState(ctx, { tail: { after: last, startedAt: tail.startedAt }, head })
        );
        // ...then hand over to the head pass: the head cursor is saved in the
        // same write that clears the tail, so no crash window loses either.
        head ??= {
          after: null,
          gteUnix: Math.floor(tail.startedAt / 1000) - 3600,
          startedAt: tail.startedAt,
          watermark: runStart,
        };
        await saveState(ctx, { tail: null, head });
      }
      // Everything that arrived at the head since the interrupted run began,
      // with its own cursor so a capped or failed head pass continues, not restarts.
      const h = head!;
      await pagePass(env, `&created[gte]=${h.gteUnix}`, h.after, (last) =>
        saveState(ctx, { tail: null, head: { ...h, after: last } })
      );
      await saveState(ctx, { tail: null, head: null });
      return { ...counts, syncedThrough: new Date(h.watermark) };
    } catch (err) {
      if (!(err instanceof StaleCursorError)) throw err;
      await saveState(ctx, { tail: null, head: null });
    }
  }

  let cursorSaved = false;
  await pagePass(env, since, null, async (last) => {
    cursorSaved = true;
    await saveState(ctx, { tail: { after: last, startedAt: runStart }, head: null });
  });
  if (cursorSaved) await saveState(ctx, { tail: null, head: null });
  return counts;
}
