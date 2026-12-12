import { createHash } from "node:crypto";

/**
 * Deterministic, high-entropy fixture secrets for tests. They are derived at runtime instead of
 * written as literals, so secret scanners (GitGuardian) do not flag test fixtures as leaked keys.
 * Never use these outside tests.
 */
export function fixtureSecret(seed: string, length = 44): string {
  let out = "";
  for (let i = 0; out.length < length; i++) {
    out += createHash("sha256").update(`muhasib-test-fixture:${seed}:${i}`).digest("base64url");
  }
  return out.slice(0, length);
}
