#!/usr/bin/env -S npx tsx
// One-shot, idempotent re-encryption of secret-vault ciphertext under the primary
// TOKEN_ENCRYPTION_KEY (T-213). The vault decrypts with the primary key, then
// TOKEN_ENCRYPTION_KEY_PREVIOUS, then the SESSION_SECRET fallback, but never rewrites a value
// on read, and MFA, webhook, backup and ecommerce secrets are written once. This script walks
// every vault-encrypted database column and rewrites values that only the previous or fallback
// key opens. Run it after setting TOKEN_ENCRYPTION_KEY, and again while rotating it; only then is
// rotating SESSION_SECRET or removing TOKEN_ENCRYPTION_KEY_PREVIOUS safe.
//
// Usage:
//   DATABASE_URL=... TOKEN_ENCRYPTION_KEY=... npx tsx scripts/ops/reencrypt-vault.ts --dry-run
//   DATABASE_URL=... TOKEN_ENCRYPTION_KEY=... npx tsx scripts/ops/reencrypt-vault.ts
//
// Safety: plaintext (unprefixed) values are never changed; each row is its own short
// transaction scoped by primary key and guarded by the old value, so a concurrent write is never
// overwritten; output is counts only, never values, ids or company data. Exits 1 when any value
// could not be decrypted with any accepted key.
//
// E-invoice company credentials live in environment variables or mounted files (not in the
// database); they are not touched here and must be re-sealed offline with sealCompanyCredentials.
import { reencryptSecret, tokenEncryptionKeyConfigured } from "../../server/services/secret-vault";

/** Every database column written through encryptSecret. */
export const VAULT_COLUMNS: ReadonlyArray<{
  table: string;
  columns: readonly string[];
  batchSize: number;
}> = [
  { table: "users", columns: ["mfa_secret_enc", "mfa_pending_secret_enc"], batchSize: 200 },
  { table: "webhook_endpoints", columns: ["secret"], batchSize: 200 },
  {
    table: "ecommerce_integrations",
    columns: ["api_key", "access_token", "refresh_token", "webhook_secret"],
    batchSize: 200,
  },
  // Sealed snapshots are large; keep batches small.
  { table: "backups", columns: ["data_snapshot"], batchSize: 5 },
];

interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}
export interface VaultPool extends Queryable {
  connect(): Promise<Queryable & { release(): void }>;
}

export interface ColumnReport {
  table: string;
  column: string;
  scanned: number;
  reencrypted: number;
  alreadyPrimary: number;
  failed: number;
}

export interface ReencryptReport {
  dryRun: boolean;
  columns: ColumnReport[];
  totals: { scanned: number; reencrypted: number; alreadyPrimary: number; failed: number };
}

export async function reencryptVault(
  pool: VaultPool,
  opts: { dryRun?: boolean } = {}
): Promise<ReencryptReport> {
  if (!tokenEncryptionKeyConfigured()) {
    throw new Error(
      "reencrypt-vault refuses to run: TOKEN_ENCRYPTION_KEY is not set (32+ chars). " +
        "Re-encrypting without it would only rewrite values under the SESSION_SECRET key."
    );
  }
  const dryRun = opts.dryRun === true;
  const columns: ColumnReport[] = [];

  for (const target of VAULT_COLUMNS) {
    const exists = await pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
      [target.table]
    );
    if (exists.rowCount === 0) continue;
    const reports = new Map<string, ColumnReport>(
      target.columns.map((column) => [
        column,
        { table: target.table, column, scanned: 0, reencrypted: 0, alreadyPrimary: 0, failed: 0 },
      ])
    );
    const encFilter = target.columns.map((c) => `${c} LIKE 'enc:v1:%'`).join(" OR ");

    let lastId = "";
    for (;;) {
      const { rows } = await pool.query(
        `SELECT id::text AS id, ${target.columns.join(", ")} FROM ${target.table}
          WHERE id::text > $1 AND (${encFilter}) ORDER BY id::text LIMIT ${target.batchSize}`,
        [lastId]
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        lastId = row.id as string;
        const sets: string[] = [];
        const params: unknown[] = [];
        const guards: string[] = [];
        for (const column of target.columns) {
          const stored = row[column];
          if (typeof stored !== "string" || !stored.startsWith("enc:v1:")) continue;
          const report = reports.get(column)!;
          report.scanned += 1;
          try {
            const result = reencryptSecret(stored);
            if (result.status === "already-primary") {
              report.alreadyPrimary += 1;
              continue;
            }
            if (result.status !== "reencrypted" || result.value == null) continue;
            report.reencrypted += 1;
            params.push(result.value);
            sets.push(`${column} = $${params.length}`);
            params.push(stored);
            guards.push(`${column} = $${params.length}`);
          } catch {
            report.failed += 1; // no accepted key opens it; never log the value or the error
          }
        }
        if (dryRun || sets.length === 0) continue;
        params.push(row.id);
        const idParam = `$${params.length}`;
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            `UPDATE ${target.table} SET ${sets.join(", ")}
              WHERE id::text = ${idParam} AND ${guards.join(" AND ")}`,
            params
          );
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      }
    }
    columns.push(...reports.values());
  }

  const totals = { scanned: 0, reencrypted: 0, alreadyPrimary: 0, failed: 0 };
  for (const c of columns) {
    totals.scanned += c.scanned;
    totals.reencrypted += c.reencrypted;
    totals.alreadyPrimary += c.alreadyPrimary;
    totals.failed += c.failed;
  }
  return { dryRun, columns, totals };
}

async function main(): Promise<void> {
  const dryRun = process.argv.slice(2).includes("--dry-run");
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  if (!tokenEncryptionKeyConfigured()) {
    console.error("TOKEN_ENCRYPTION_KEY (32+ chars) must be set; refusing to run.");
    process.exit(2);
  }
  const { pool } = await import("../../server/db");
  const report = await reencryptVault(pool as unknown as VaultPool, { dryRun });
  console.log(dryRun ? "DRY RUN (no rows written)" : "Re-encryption complete");
  for (const c of report.columns) {
    console.log(
      `${c.table}.${c.column}: scanned=${c.scanned} reencrypted=${c.reencrypted} ` +
        `alreadyPrimary=${c.alreadyPrimary} failed=${c.failed}`
    );
  }
  console.log(
    `total: scanned=${report.totals.scanned} reencrypted=${report.totals.reencrypted} ` +
      `alreadyPrimary=${report.totals.alreadyPrimary} failed=${report.totals.failed}`
  );
  await (pool as unknown as { end(): Promise<void> }).end();
  process.exit(report.totals.failed > 0 ? 1 : 0);
}

if (/reencrypt-vault\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
  main().catch((err) => {
    console.error("reencrypt-vault failed:", err instanceof Error ? err.name : "error");
    process.exit(1);
  });
}
