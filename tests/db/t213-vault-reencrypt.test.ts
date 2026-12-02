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
import { reencryptVault, type VaultPool } from "../../scripts/ops/reencrypt-vault";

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

  const dry = await reencryptVault(pool, { dryRun: true });
  expect(dry.dryRun).toBe(true);
  expect(dry.totals.reencrypted).toBeGreaterThanOrEqual(3);
  const [afterDry] = await h.sql<{ mfa_secret_enc: string }>(
    `SELECT mfa_secret_enc FROM users WHERE id = $1`,
    [t.user.id]
  );
  expect(afterDry.mfa_secret_enc).toBe(mfa);

  const first = await reencryptVault(pool);
  expect(first.totals.reencrypted).toBeGreaterThanOrEqual(3);
  expect(first.totals.failed).toBe(0);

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
  const second = await reencryptVault(pool);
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
  setEnv("TOKEN_ENCRYPTION_KEY", "t213_unrelated_key_that_is_long_enough_99999");
  const foreign = encryptSecret("foreign")!;
  await h.sql(`UPDATE users SET mfa_secret_enc = $2 WHERE id = $1`, [t.user.id, foreign]);
  setEnv("TOKEN_ENCRYPTION_KEY", PRIMARY);
  const report = await reencryptVault(await vaultPool());
  expect(report.totals.failed).toBe(1);
  expect(JSON.stringify(report)).not.toContain(foreign);
  const [row] = await h.sql<{ mfa_secret_enc: string }>(
    `SELECT mfa_secret_enc FROM users WHERE id = $1`,
    [t.user.id]
  );
  expect(row.mfa_secret_enc).toBe(foreign);
});
