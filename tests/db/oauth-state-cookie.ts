/** The browser-bound OAuth state cookie a provider start sets (non-production name). */
import { createHmac } from "node:crypto";

export async function oauthStateCookie(provider: string, state = "s"): Promise<string> {
  const { getEnv } = await import("../../server/config/env");
  const proof = createHmac("sha256", getEnv().SESSION_SECRET)
    .update(`${provider}-browser:${state}`)
    .digest("hex");
  return `muhasib-${provider}-state=${proof}`;
}

/** Request options carrying that cookie. */
export async function withOAuthState(provider: string, state = "s") {
  return { headers: { cookie: await oauthStateCookie(provider, state) } };
}
