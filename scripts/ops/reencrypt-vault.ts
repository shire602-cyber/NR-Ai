#!/usr/bin/env -S npx tsx
// One-shot, idempotent re-encryption of secret-vault ciphertext under the primary
// TOKEN_ENCRYPTION_KEY (T-213). The vault decrypts with the primary key, then
// TOKEN_ENCRYPTION_KEY_PREVIOUS, then the SESSION_SECRET fallback, but never rewrites a value
// on read, and MFA, webhook, backup and ecommerce secrets are written once. This script walks
// every vault-encrypted database column and rewrites values that only the previous or fallback
// key opens. Only after a clean run is rotating SESSION_SECRET or removing
// TOKEN_ENCRYPTION_KEY_PREVIOUS safe.
//
// Default: READ ONLY (dry run, counts only). Writing needs --apply.
//
// Usage on Railway: run it INSIDE the running service (`railway ssh`). The image ships the bundle
// dist/reencrypt-vault.js (an esbuild step of `npm run build`; tsx is a devDependency and is not in
// the image), so it uses the service's private DATABASE_URL and its own TOKEN_ENCRYPTION_KEY:
//   node dist/reencrypt-vault.js            # dry run: check the mix looks right
//   node dist/reencrypt-vault.js --apply    # write
// From a checkout (dev or CI) it runs as `npx tsx scripts/ops/reencrypt-vault.ts [--apply]`.
// `railway run` from a laptop does not work: it injects the private *.railway.internal DATABASE_URL.
// Re-run --apply until reencrypted=0, conflict=0 and failed=0.
//
// Safety: plaintext (unprefixed) values are never changed; each row is its own short
// transaction scoped by primary key and guarded by the old value (a concurrent write is counted
// as a conflict, never overwritten); output is counts only, never values, ids or company data.
// Exit code 1 when any value failed to decrypt or any row conflicted.
//
// E-invoice company credentials live in environment variables or mounted files (not in the
// database); they are not touched here and must be re-sealed offline with sealCompanyCredentials.
import "dotenv/config";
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
  conflict: number;
}

export interface ReencryptReport {
  apply: boolean;
  columns: ColumnReport[];
  totals: {
    scanned: number;
    reencrypted: number;
    alreadyPrimary: number;
    failed: number;
    conflict: number;
  };
}

export interface ReencryptOptions {
  /** Write changes. Default false (read-only). */
  apply?: boolean;
  /** Test hook, called just before each guarded UPDATE. Never receives values. */
  beforeWrite?: (info: { table: string; id: string }) => Promise<void>;
}

/** Error carrying only the table and SQLSTATE, never a value. */
export class VaultReencryptError extends Error {
  constructor(
    readonly table: string,
    readonly code: string | undefined
  ) {
    super("reencrypt-vault failed");
    this.name = "VaultReencryptError";
  }
}

const hasDecryptKey = () =>
  (process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS?.length ?? 0) >= 32 ||
  (process.env.SESSION_SECRET?.length ?? 0) >= 32;

async function scan(pool: VaultPool, opts: ReencryptOptions): Promise<ReencryptReport> {
  const apply = opts.apply === true;
  const columns: ColumnReport[] = [];

  for (const target of VAULT_COLUMNS) {
    try {
      const exists = await pool.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
        [target.table]
      );
      if (exists.rowCount === 0) continue;
      const reports = new Map<string, ColumnReport>(
        target.columns.map((column) => [
          column,
          {
            table: target.table,
            column,
            scanned: 0,
            reencrypted: 0,
            alreadyPrimary: 0,
            failed: 0,
            conflict: 0,
          },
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
          const changed: string[] = [];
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
              changed.push(column);
              params.push(result.value);
              sets.push(`${column} = $${params.length}`);
              params.push(stored);
              guards.push(`${column} = $${params.length}`);
            } catch {
              report.failed += 1; // no accepted key opens it; never log the value or the error
            }
          }
          if (changed.length === 0) continue;
          if (!apply) {
            for (const column of changed) reports.get(column)!.reencrypted += 1;
            continue;
          }
          params.push(row.id);
          const idParam = `$${params.length}`;
          await opts.beforeWrite?.({ table: target.table, id: row.id });
          const client = await pool.connect();
          let written = 0;
          try {
            await client.query("BEGIN");
            const res = await client.query(
              `UPDATE ${target.table} SET ${sets.join(", ")}
                WHERE id::text = ${idParam} AND ${guards.join(" AND ")}`,
              params
            );
            written = res.rowCount ?? 0;
            await client.query("COMMIT");
          } catch (err) {
            await client.query("ROLLBACK").catch(() => undefined);
            throw err;
          } finally {
            client.release();
          }
          // Count only what the guarded UPDATE actually wrote.
          for (const column of changed) {
            const report = reports.get(column)!;
            if (written === 1) report.reencrypted += 1;
            else report.conflict += 1;
          }
        }
      }
      columns.push(...reports.values());
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      throw new VaultReencryptError(target.table, typeof code === "string" ? code : undefined);
    }
  }

  const totals = { scanned: 0, reencrypted: 0, alreadyPrimary: 0, failed: 0, conflict: 0 };
  for (const c of columns) {
    totals.scanned += c.scanned;
    totals.reencrypted += c.reencrypted;
    totals.alreadyPrimary += c.alreadyPrimary;
    totals.failed += c.failed;
    totals.conflict += c.conflict;
  }
  return { apply, columns, totals };
}

export async function reencryptVault(
  pool: VaultPool,
  opts: ReencryptOptions = {}
): Promise<ReencryptReport> {
  if (!tokenEncryptionKeyConfigured()) {
    throw new Error(
      "reencrypt-vault refuses to run: TOKEN_ENCRYPTION_KEY is not set (32+ chars). " +
        "Re-encrypting without it would only rewrite values under the SESSION_SECRET key."
    );
  }
  if (opts.apply !== true) return scan(pool, opts);
  if (!hasDecryptKey()) {
    throw new Error(
      "reencrypt-vault refuses --apply: neither TOKEN_ENCRYPTION_KEY_PREVIOUS nor SESSION_SECRET " +
        "is present, so there is no old key to read old values with."
    );
  }
  const preview = await scan(pool, { ...opts, apply: false });
  if (preview.totals.alreadyPrimary === 0 && preview.totals.failed > 0) {
    throw new Error(
      "reencrypt-vault refuses --apply: the dry run found undecryptable values and none under " +
        "the primary key. TOKEN_ENCRYPTION_KEY is likely the wrong key."
    );
  }
  return scan(pool, opts);
}

/** Exit status for a finished run: non-zero when anything failed or conflicted. */
export function exitCodeFor(report: ReencryptReport): number {
  return report.totals.failed > 0 || report.totals.conflict > 0 ? 1 : 0;
}

function describeTarget(): string {
  try {
    const url = new URL(process.env.DATABASE_URL ?? "");
    return `host=${url.hostname} database=${decodeURIComponent(url.pathname.replace(/^\//, ""))}`;
  } catch {
    return "host=unknown database=unknown";
  }
}

async function main(): Promise<void> {
  const apply = process.argv.slice(2).includes("--apply");
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  console.log(`Target: ${describeTarget()}`);
  console.log(
    `Keys present: primary=${tokenEncryptionKeyConfigured()} ` +
      `previous=${(process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS?.length ?? 0) >= 32} ` +
      `sessionFallback=${(process.env.SESSION_SECRET?.length ?? 0) >= 32}`
  );
  console.log(apply ? "Mode: APPLY (writes)" : "Mode: DRY RUN (read only; pass --apply to write)");
  if (!tokenEncryptionKeyConfigured()) {
    console.error("TOKEN_ENCRYPTION_KEY (32+ chars) must be set; refusing to run.");
    process.exit(2);
  }
  const { pool } = await import("../../server/db");
  let report: ReencryptReport;
  try {
    report = await reencryptVault(pool as unknown as VaultPool, { apply });
  } catch (err) {
    if (err instanceof VaultReencryptError) {
      console.error(`reencrypt-vault failed: table=${err.table} code=${err.code ?? "none"}`);
    } else {
      console.error(err instanceof Error ? err.message : "reencrypt-vault failed");
    }
    process.exit(1);
  }
  for (const c of report.columns) {
    console.log(
      `${c.table}.${c.column}: scanned=${c.scanned} reencrypted=${c.reencrypted} ` +
        `alreadyPrimary=${c.alreadyPrimary} failed=${c.failed} conflict=${c.conflict}`
    );
  }
  const t = report.totals;
  console.log(
    `total: scanned=${t.scanned} reencrypted=${t.reencrypted} alreadyPrimary=${t.alreadyPrimary} ` +
      `failed=${t.failed} conflict=${t.conflict}` +
      (apply ? "" : " (dry run: reencrypted = would rewrite)")
  );
  await (pool as unknown as { end(): Promise<void> }).end();
  process.exit(exitCodeFor(report));
}

/**
 * True when this file is the entry point: the tsx source (scripts/ops/reencrypt-vault.ts) or the
 * bundle shipped in the image (dist/reencrypt-vault.js). Importing the module (tests) is never a run.
 */
export function isDirectExecution(argv1: string | undefined): boolean {
  return /(^|[\\/])reencrypt-vault\.[cm]?[jt]s$/.test(argv1 ?? "");
}

if (isDirectExecution(process.argv[1])) {
  main().catch((err) => {
    console.error("reencrypt-vault failed:", err instanceof Error ? err.name : "error");
    process.exit(1);
  });
}
