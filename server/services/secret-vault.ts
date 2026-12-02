/**
 * Application-layer encryption for credentials stored in database columns.
 *
 * AES-256-GCM. The key comes from TOKEN_ENCRYPTION_KEY (32+ chars) when set,
 * otherwise it is derived from SESSION_SECRET via HKDF so encryption is
 * always on without new deployment configuration. New writes always use
 * TOKEN_ENCRYPTION_KEY when set. Decryption tries that key first, then the
 * optional decrypt-only TOKEN_ENCRYPTION_KEY_PREVIOUS (32+ chars, used while
 * rotating the key), then the SESSION_SECRET-derived key, so ciphertext written
 * before the dedicated key was configured stays readable (AES-GCM authenticates,
 * so a wrong key fails rather than returning garbage). Ciphertext is never
 * re-encrypted on read: run scripts/ops/reencrypt-vault.ts (reencryptSecret)
 * before rotating SESSION_SECRET or removing TOKEN_ENCRYPTION_KEY_PREVIOUS.
 *
 * Format: enc:v1:<iv b64>:<tag b64>:<ciphertext b64>
 * decryptSecret passes legacy plaintext (no prefix) through unchanged, so
 * pre-existing rows keep working and get re-encrypted on next write.
 */
import crypto from "node:crypto";

const PREFIX = "enc:v1:";

let cachedKey: Buffer | null = null;
let cachedFallbackKey: Buffer | null | undefined;
let cachedPreviousKey: Buffer | null | undefined;

function derive(source: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      source,
      Buffer.alloc(0),
      "muhasib-secret-vault-v1",
      32
    ) as unknown as ArrayBuffer
  );
}

function key(): Buffer {
  if (cachedKey) return cachedKey;
  const source = process.env.TOKEN_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!source || source.length < 32) {
    throw new Error("secret-vault requires TOKEN_ENCRYPTION_KEY or SESSION_SECRET (>=32 chars)");
  }
  cachedKey = derive(source);
  return cachedKey;
}

/** SESSION_SECRET-derived key, only when it differs from the primary key (decrypt-only). */
function fallbackKey(): Buffer | null {
  if (cachedFallbackKey !== undefined) return cachedFallbackKey;
  const session = process.env.SESSION_SECRET;
  if (!process.env.TOKEN_ENCRYPTION_KEY || !session || session.length < 32) {
    cachedFallbackKey = null;
  } else {
    cachedFallbackKey = derive(session);
  }
  return cachedFallbackKey;
}

/** Optional TOKEN_ENCRYPTION_KEY_PREVIOUS (32+ chars), decrypt-only, for key rotation. */
function previousKey(): Buffer | null {
  if (cachedPreviousKey !== undefined) return cachedPreviousKey;
  const prev = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
  cachedPreviousKey = prev && prev.length >= 32 ? derive(prev) : null;
  return cachedPreviousKey;
}

function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

export function encryptSecret(plain: string | null | undefined): string | null {
  if (plain == null || plain === "") return plain ?? null;
  if (plain.startsWith(PREFIX)) return plain; // already encrypted
  return seal(plain);
}

/**
 * Try every accepted key in order: primary, previous, SESSION_SECRET fallback. `index` is the
 * position of the key that worked (0 = primary). When none works the primary key's error is
 * thrown; it carries no key material.
 */
function openWithAnyKey(stored: string): { plain: string; index: number } {
  const [ivB64, tagB64, dataB64] = stored.slice(PREFIX.length).split(":");
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error("secret-vault: malformed ciphertext");
  }
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const data = Buffer.from(dataB64, "base64");
  const open = (k: Buffer): string => {
    const decipher = crypto.createDecipheriv("aes-256-gcm", k, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  };
  const candidates = [key(), previousKey(), fallbackKey()].filter((k): k is Buffer => k !== null);
  let first: unknown;
  for (let i = 0; i < candidates.length; i += 1) {
    try {
      return { plain: open(candidates[i]), index: i };
    } catch (err) {
      if (i === 0) first = err;
    }
  }
  throw first;
}

export function decryptSecret(stored: string | null | undefined): string | null {
  if (stored == null || stored === "") return stored ?? null;
  if (!stored.startsWith(PREFIX)) return stored; // legacy plaintext row
  return openWithAnyKey(stored).plain;
}

export type ReencryptStatus = "reencrypted" | "already-primary" | "not-encrypted" | "empty";

/**
 * Decrypt with any accepted key (primary, previous, fallback) and re-encrypt with the primary
 * key. A value already under the primary key is returned unchanged. Plaintext (no prefix) is
 * never touched: encrypting it is the plaintext backfill's job. Throws when no accepted key
 * opens the ciphertext.
 */
export function reencryptSecret(stored: string | null | undefined): {
  value: string | null;
  status: ReencryptStatus;
} {
  if (stored == null || stored === "") return { value: stored ?? null, status: "empty" };
  if (!stored.startsWith(PREFIX)) return { value: stored, status: "not-encrypted" };
  const { plain, index } = openWithAnyKey(stored);
  if (index === 0) return { value: stored, status: "already-primary" };
  return { value: seal(plain), status: "reencrypted" };
}

export function isEncryptedSecret(stored: string | null | undefined): boolean {
  return typeof stored === "string" && stored.startsWith(PREFIX);
}

/** Test hook: reset the cached key after env mutation. */
export function __resetSecretVaultForTests(): void {
  cachedKey = null;
  cachedFallbackKey = undefined;
  cachedPreviousKey = undefined;
}

/**
 * True only when TOKEN_ENCRYPTION_KEY, as key() reads it, is usable (32+ chars). Never exposes the
 * value. A key that is set but shorter makes key() throw, so it counts as not configured.
 */
export function tokenEncryptionKeyConfigured(): boolean {
  return (process.env.TOKEN_ENCRYPTION_KEY?.length ?? 0) >= 32;
}
