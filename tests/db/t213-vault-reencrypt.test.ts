/**
 * T-213: fallback-era secret-vault ciphertext is re-encrypted under TOKEN_ENCRYPTION_KEY by
 * scripts/ops/reencrypt-vault.ts; afterwards it decrypts with only the primary key set. A second
 * run changes nothing, plaintext is never touched, and dry-run writes nothing.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { useHarness } from "./harness";
import {
  __resetSecretVaultForTests,
  decryptSecret,
  encryptSecret,
} from "../../server/services/secret-vault";
import { exitCodeFor, reencryptVault, type VaultPool } from "../../scripts/ops/reencrypt-vault";

const h = useHarness();

const SESSION = "t213_session_secret_that_is_long_enough_12345";
const PRIMARY = "t213_primary_token_key_that_is_long_enough_67";

const originalEnv = {
  session: process.env.SESSION_SECRET,
  primary: process.env.TOKEN_ENCRYPTION_KEY,
  previous: process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS,
};
const setEnv = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  __resetSecretVaultForTests();
};
beforeEach(() => {
  setEnv("SESSION_SECRET", SESSION);
  setEnv("TOKEN_ENCRYPTION_KEY", undefined);
  setEnv("TOKEN_ENCRYPTION_KEY_PREVIOUS", undefined);
});
afterEach(() => {
  setEnv("SESSION_SECRET", originalEnv.session);
  setEnv("TOKEN_ENCRYPTION_KEY", originalEnv.primary);
  setEnv("TOKEN_ENCRYPTION_KEY_PREVIOUS", originalEnv.previous);
});

async function vaultPool(): Promise<VaultPool> {
  const { pool } = await import("../../server/db");
  return pool as unknown as VaultPool;
}

it("re-encrypts fallback-era MFA and webhook secrets, then changes 0 rows", async () => {
  const t = await h.createTenant();
  // Written before TOKEN_ENCRYPTION_KEY existed: encrypted under the SESSION_SECRET key.
  const mfa = encryptSecret("JBSWY3DPEHPK3PXP")!;
  const pending = encryptSecret("PENDINGSECRET234")!;
  const webhook = encryptSecret("whsec_abc123")!;
  const plainWebhook = "whsec_legacy_plaintext";
  await h.sql(`UPDATE users SET mfa_secret_enc = $2, mfa_pending_secret_enc = $3 WHERE id = $1`, [
    t.user.id,
    mfa,
    pending,
  ]);
  const [ep] = await h.sql<{ id: string }>(
    `INSERT INTO webhook_endpoints (company_id, url, secret, events, created_by)
     VALUES ($1, 'https://example.test/hook', $2, '*', $3) RETURNING id`,
    [t.company.id, webhook, t.user.id]
  );
  const [plainEp] = await h.sql<{ id: string }>(
    `INSERT INTO webhook_endpoints (company_id, url, secret, events, created_by)
     VALUES ($1, 'https://example.test/plain', $2, '*', $3) RETURNING id`,
    [t.company.id, plainWebhook, t.user.id]
  );

  // The primary key is configured later; the fallback still reads old values but never rewrites.
  setEnv("TOKEN_ENCRYPTION_KEY", PRIMARY);
  const pool = await vaultPool();

  const dry = await reencryptVault(pool); // read-only by default
  expect(dry.apply).toBe(false);
  expect(dry.totals.reencrypted).toBeGreaterThanOrEqual(3);
  const [afterDry] = await h.sql<{ mfa_secret_enc: string }>(
    `SELECT mfa_secret_enc FROM users WHERE id = $1`,
    [t.user.id]
  );
  expect(afterDry.mfa_secret_enc).toBe(mfa);

  const first = await reencryptVault(pool, { apply: true });
  expect(first.totals.reencrypted).toBeGreaterThanOrEqual(3);
  expect(first.totals.failed).toBe(0);
  expect(first.totals.conflict).toBe(0);
  expect(exitCodeFor(first)).toBe(0);

  // Only the primary key is set now: no fallback, no previous.
  setEnv("SESSION_SECRET", undefined);
  const [u] = await h.sql<{ mfa_secret_enc: string; mfa_pending_secret_enc: string }>(
    `SELECT mfa_secret_enc, mfa_pending_secret_enc FROM users WHERE id = $1`,
    [t.user.id]
  );
  expect(decryptSecret(u.mfa_secret_enc)).toBe("JBSWY3DPEHPK3PXP");
  expect(decryptSecret(u.mfa_pending_secret_enc)).toBe("PENDINGSECRET234");
  const [w] = await h.sql<{ secret: string }>(
    `SELECT secret FROM webhook_endpoints WHERE id = $1`,
    [ep.id]
  );
  expect(decryptSecret(w.secret)).toBe("whsec_abc123");
  const [p] = await h.sql<{ secret: string }>(
    `SELECT secret FROM webhook_endpoints WHERE id = $1`,
    [plainEp.id]
  );
  expect(p.secret).toBe(plainWebhook); // plaintext never changed

  // Idempotent: a second run rewrites nothing.
  setEnv("SESSION_SECRET", SESSION);
  const second = await reencryptVault(pool, { apply: true });
  expect(second.totals.reencrypted).toBe(0);
  expect(second.totals.failed).toBe(0);
  const [again] = await h.sql<{ mfa_secret_enc: string }>(
    `SELECT mfa_secret_enc FROM users WHERE id = $1`,
    [t.user.id]
  );
  expect(again.mfa_secret_enc).toBe(u.mfa_secret_enc);
});

it("refuses to run without TOKEN_ENCRYPTION_KEY", async () => {
  const pool = await vaultPool();
  await expect(reencryptVault(pool)).rejects.toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
});

it("counts, never prints, values it cannot decrypt", async () => {
  const t = await h.createTenant();
  // Earlier tests in this file left primary-key rows behind; start from a clean vault.
  await h.sql(`UPDATE users SET mfa_secret_enc = NULL, mfa_pending_secret_enc = NULL`);
  await h.sql(`UPDATE webhook_endpoints SET secret = 'plain'`);
  setEnv("TOKEN_ENCRYPTION_KEY", "t213_unrelated_key_that_is_long_enough_99999");
  const foreign = encryptSecret("foreign")!;
  await h.sql(`UPDATE users SET mfa_secret_enc = $2 WHERE id = $1`, [t.user.id, foreign]);
  setEnv("TOKEN_ENCRYPTION_KEY", PRIMARY);
  const pool = await vaultPool();
  const report = await reencryptVault(pool);
  expect(report.totals.failed).toBe(1);
  expect(exitCodeFor(report)).toBe(1);
  // No row is already under the primary key here (a likely wrong key): --apply is refused.
  await expect(reencryptVault(pool, { apply: true })).rejects.toThrow(/likely the wrong key/);
  expect(JSON.stringify(report)).not.toContain(foreign);
  const [row] = await h.sql<{ mfa_secret_enc: string }>(
    `SELECT mfa_secret_enc FROM users WHERE id = $1`,
    [t.user.id]
  );
  expect(row.mfa_secret_enc).toBe(foreign);
  await h.sql(`UPDATE users SET mfa_secret_enc = NULL WHERE id = $1`, [t.user.id]);
});

it("counts a row changed between read and write as a conflict, not a rewrite", async () => {
  const t = await h.createTenant();
  const old = encryptSecret("racy")!;
  await h.sql(`UPDATE users SET mfa_secret_enc = $2 WHERE id = $1`, [t.user.id, old]);
  setEnv("TOKEN_ENCRYPTION_KEY", PRIMARY);
  const concurrent = encryptSecret("changed-by-someone-else")!;
  const report = await reencryptVault(await vaultPool(), {
    apply: true,
    beforeWrite: async ({ table, id }) => {
      if (table === "users" && id === t.user.id) {
        await h.sql(`UPDATE users SET mfa_secret_enc = $2 WHERE id = $1`, [id, concurrent]);
      }
    },
  });
  const col = report.columns.find((c) => c.table === "users" && c.column === "mfa_secret_enc")!;
  expect(col.conflict).toBe(1);
  expect(col.reencrypted).toBe(0);
  expect(report.totals.conflict).toBe(1);
  expect(exitCodeFor(report)).toBe(1);
  const [row] = await h.sql<{ mfa_secret_enc: string }>(
    `SELECT mfa_secret_enc FROM users WHERE id = $1`,
    [t.user.id]
  );
  expect(row.mfa_secret_enc).toBe(concurrent); // the concurrent write was not overwritten
});

it("refuses --apply when no old decrypt key is present", async () => {
  setEnv("TOKEN_ENCRYPTION_KEY", PRIMARY);
  setEnv("SESSION_SECRET", undefined);
  await expect(reencryptVault(await vaultPool(), { apply: true })).rejects.toThrow(
    /neither TOKEN_ENCRYPTION_KEY_PREVIOUS nor SESSION_SECRET/
  );
});

it("re-encrypts fallback-era ecommerce tokens and backup snapshots", async () => {
  // Imported lazily: backup.service loads server/db, which must see the harness DATABASE_URL.
  const { sealSnapshot, openSnapshot } = await import("../../server/services/backup.service");
  const t = await h.createTenant();
  const token = encryptSecret("shpat_token")!;
  const apiKey = encryptSecret("sk_key")!;
  const [integ] = await h.sql<{ id: string }>(
    `INSERT INTO ecommerce_integrations (company_id, platform, access_token, api_key)
     VALUES ($1, 'shopify', $2, $3) RETURNING id`,
    [t.company.id, token, apiKey]
  );
  const { sealed, checksum } = sealSnapshot({
    version: "2",
    createdAt: new Date().toISOString(),
    companyId: t.company.id,
    tables: { accounts: [{ id: "a1", name: "Cash" }] },
  });
  const [bk] = await h.sql<{ id: string }>(
    `INSERT INTO backups (company_id, name, backup_type, status, data_snapshot, checksum, encrypted)
     VALUES ($1, 'b', 'manual', 'completed', $2, $3, true) RETURNING id`,
    [t.company.id, sealed, checksum]
  );

  setEnv("TOKEN_ENCRYPTION_KEY", PRIMARY);
  const report = await reencryptVault(await vaultPool(), { apply: true });
  expect(report.totals.failed).toBe(0);

  setEnv("SESSION_SECRET", undefined); // only the primary key remains
  const [e] = await h.sql<{ access_token: string; api_key: string }>(
    `SELECT access_token, api_key FROM ecommerce_integrations WHERE id = $1`,
    [integ.id]
  );
  expect(decryptSecret(e.access_token)).toBe("shpat_token");
  expect(decryptSecret(e.api_key)).toBe("sk_key");
  const [b] = await h.sql<{ data_snapshot: string; checksum: string }>(
    `SELECT data_snapshot, checksum FROM backups WHERE id = $1`,
    [bk.id]
  );
  expect(b.data_snapshot).not.toBe(sealed);
  const opened = openSnapshot(b.data_snapshot, b.checksum); // verifies the checksum
  expect("tables" in opened.snapshot && opened.snapshot.tables.accounts).toHaveLength(1);
});
