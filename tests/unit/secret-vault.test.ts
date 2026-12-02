import { beforeEach, describe, expect, it } from "vitest";

import {
  __resetSecretVaultForTests,
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
} from "../../server/services/secret-vault";

describe("secret vault", () => {
  beforeEach(() => {
    process.env.SESSION_SECRET = "unit_test_session_secret_that_is_long_enough";
    delete process.env.TOKEN_ENCRYPTION_KEY;
    __resetSecretVaultForTests();
  });

  it("round-trips secrets through AES-256-GCM", () => {
    const stored = encryptSecret("lean-access-token-abc123");
    expect(stored).not.toContain("lean-access-token");
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(decryptSecret(stored)).toBe("lean-access-token-abc123");
  });

  it("passes legacy plaintext rows through unchanged", () => {
    expect(decryptSecret("legacy-plaintext-token")).toBe("legacy-plaintext-token");
    expect(isEncryptedSecret("legacy-plaintext-token")).toBe(false);
  });

  it("handles null/empty and never double-encrypts", () => {
    expect(encryptSecret(null)).toBeNull();
    expect(encryptSecret("")).toBe("");
    const once = encryptSecret("tok")!;
    expect(encryptSecret(once)).toBe(once);
  });

  it("rejects tampered ciphertext", () => {
    const stored = encryptSecret("sensitive")!;
    const tampered = stored.slice(0, -4) + "AAAA";
    expect(() => decryptSecret(tampered)).toThrow();
  });

  it("writes with TOKEN_ENCRYPTION_KEY and still decrypts fallback-era ciphertext", () => {
    const viaSession = encryptSecret("tok")!;
    process.env.TOKEN_ENCRYPTION_KEY = "dedicated_token_key_that_is_long_enough_123";
    __resetSecretVaultForTests();
    expect(decryptSecret(viaSession)).toBe("tok");
    const viaKey = encryptSecret("tok2")!;
    expect(decryptSecret(viaKey)).toBe("tok2");
    // New writes use the dedicated key: they do not decrypt with SESSION_SECRET alone.
    delete process.env.TOKEN_ENCRYPTION_KEY;
    __resetSecretVaultForTests();
    expect(() => decryptSecret(viaKey)).toThrow();
  });

  it("treats a key under 32 chars as not configured", async () => {
    const { tokenEncryptionKeyConfigured } = await import("../../server/services/secret-vault");
    expect(tokenEncryptionKeyConfigured()).toBe(false);
    process.env.TOKEN_ENCRYPTION_KEY = "too-short";
    expect(tokenEncryptionKeyConfigured()).toBe(false);
    process.env.TOKEN_ENCRYPTION_KEY = "k".repeat(32);
    expect(tokenEncryptionKeyConfigured()).toBe(true);
  });

  it("still rejects ciphertext from an unrelated key and tampering when the key is set", () => {
    process.env.TOKEN_ENCRYPTION_KEY = "dedicated_token_key_that_is_long_enough_123";
    __resetSecretVaultForTests();
    const stored = encryptSecret("sensitive")!;
    expect(() => decryptSecret(stored.slice(0, -4) + "AAAA")).toThrow();
    process.env.TOKEN_ENCRYPTION_KEY = "another_token_key_that_is_long_enough_456789";
    __resetSecretVaultForTests();
    expect(() => decryptSecret(stored)).toThrow();
  });
});
