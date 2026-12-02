import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  __resetSecretVaultForTests,
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  reencryptSecret,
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

  describe("key order, previous key and re-encryption (T-213)", () => {
    const PRIMARY = "primary_token_key_that_is_long_enough_000001";
    const PREVIOUS = "previous_token_key_that_is_long_enough_00002";
    const useKeys = (primary?: string, previous?: string) => {
      if (primary) process.env.TOKEN_ENCRYPTION_KEY = primary;
      else delete process.env.TOKEN_ENCRYPTION_KEY;
      if (previous) process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previous;
      else delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
      __resetSecretVaultForTests();
    };
    beforeEach(() => useKeys());
    afterEach(() => useKeys());

    it("encryptSecret leaves fallback-era ciphertext under the fallback key (the gap)", () => {
      const fallbackEra = encryptSecret("tok")!;
      useKeys(PRIMARY);
      expect(encryptSecret(fallbackEra)).toBe(fallbackEra);
      // Still only the SESSION_SECRET key opens it: removing the fallback would lose it.
      expect(reencryptSecret(fallbackEra).status).toBe("reencrypted");
    });

    it("decrypts with the primary, previous and fallback keys", () => {
      const underFallback = encryptSecret("a")!;
      useKeys(PREVIOUS);
      const underPrevious = encryptSecret("b")!;
      useKeys(PRIMARY, PREVIOUS);
      const underPrimary = encryptSecret("c")!;
      expect(decryptSecret(underPrimary)).toBe("c");
      expect(decryptSecret(underPrevious)).toBe("b");
      expect(decryptSecret(underFallback)).toBe("a");
    });

    it("tries the previous key before the fallback", () => {
      useKeys(PREVIOUS);
      const underPrevious = encryptSecret("b")!;
      // Same ciphertext still opens when previous is set and the fallback is also present.
      useKeys(PRIMARY, PREVIOUS);
      expect(reencryptSecret(underPrevious).status).toBe("reencrypted");
    });

    it("re-encrypts previous-key and fallback ciphertext to the primary key only", () => {
      const underFallback = encryptSecret("a")!;
      useKeys(PREVIOUS);
      const underPrevious = encryptSecret("b")!;
      useKeys(PRIMARY, PREVIOUS);
      for (const [stored, plain] of [
        [underFallback, "a"],
        [underPrevious, "b"],
      ] as const) {
        const result = reencryptSecret(stored);
        expect(result.status).toBe("reencrypted");
        expect(result.value).not.toBe(stored);
        // Only the primary key is set now; neither previous nor the SESSION_SECRET fallback.
        useKeys(PRIMARY);
        delete process.env.SESSION_SECRET;
        expect(decryptSecret(result.value)).toBe(plain);
        process.env.SESSION_SECRET = "unit_test_session_secret_that_is_long_enough";
        useKeys(PRIMARY, PREVIOUS);
      }
    });

    it("is a no-op for primary-key, plaintext and empty values", () => {
      useKeys(PRIMARY);
      const stored = encryptSecret("c")!;
      expect(reencryptSecret(stored)).toEqual({ value: stored, status: "already-primary" });
      expect(reencryptSecret("legacy-plain")).toEqual({
        value: "legacy-plain",
        status: "not-encrypted",
      });
      expect(reencryptSecret(null).status).toBe("empty");
      expect(reencryptSecret("").status).toBe("empty");
    });

    it("rejects an unrelated key, and ignores a previous key under 32 chars", () => {
      useKeys("unrelated_token_key_that_is_long_enough_0003");
      const unrelated = encryptSecret("x")!;
      useKeys(PRIMARY, PREVIOUS);
      let message = "";
      try {
        decryptSecret(unrelated);
      } catch (err) {
        message = String((err as Error).message);
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(PRIMARY);
      expect(message).not.toContain(PREVIOUS);
      expect(() => reencryptSecret(unrelated)).toThrow();

      useKeys(PREVIOUS);
      const underPrevious = encryptSecret("b")!;
      useKeys(PRIMARY, "short");
      delete process.env.SESSION_SECRET;
      __resetSecretVaultForTests();
      expect(() => decryptSecret(underPrevious)).toThrow();
      process.env.SESSION_SECRET = "unit_test_session_secret_that_is_long_enough";
    });
  });
});
