/** T-1068: the OAuth state is bound to the browser that started the flow, for every provider. */
import { describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";
import { oauthStateCookie } from "./oauth-state-cookie";

const mocks = vi.hoisted(() => ({ consumed: 0 }));

vi.mock("../../server/services/oauth.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/oauth.service")>();
  return {
    ...actual,
    createOAuthAuthorizationUrl: vi.fn(
      async () => new URL("https://accounts.google.com/authorize?state=s")
    ),
    consumeOAuthState: vi.fn(async (provider: string) => {
      mocks.consumed += 1;
      return { state: "s", provider, codeVerifier: "v", nonce: "n", nextPath: "/dashboard" };
    }),
    exchangeOAuthCallback: vi.fn(async () => ({
      provider: "google",
      issuer: "https://accounts.google.com",
      subject: "t1068-sub",
      email: "t1068-binding@harness.test",
      emailVerified: true,
      name: "Binding Person",
      claims: { sub: "t1068-sub" },
    })),
  };
});

const h = useHarness();
const setsAuthCookie = (headers: Headers) =>
  headers.getSetCookie().some((c) => /^muhasib-access=[^;]+/.test(c));

describe("T-1068 Google sign-in is bound to the starting browser", () => {
  it("start sets the state cookie; a callback without it is refused before the state is used", async () => {
    const start = await h.anon.get("/api/auth/oauth/google/start");
    expect(start.status).toBe(302);
    const cookie = start.headers.getSetCookie().find((c) => c.startsWith("muhasib-google-state="));
    expect(cookie).toBeTruthy();
    expect(cookie!.toLowerCase()).toContain("samesite=lax");
    expect(cookie!.toLowerCase()).toContain("httponly");

    mocks.consumed = 0;
    const bare = await h.anon.get("/api/auth/oauth/google/callback?state=s&code=c");
    expect(bare.status).toBe(302);
    expect(bare.headers.get("location")).toContain("error");
    expect(setsAuthCookie(bare.headers)).toBe(false);
    expect(mocks.consumed).toBe(0);

    const wrong = await h.anon.get("/api/auth/oauth/google/callback?state=s&code=c", {
      headers: { cookie: "muhasib-google-state=not-the-proof" },
    });
    expect(wrong.headers.get("location")).toContain("error");
    expect(mocks.consumed).toBe(0);

    const good = await h.anon.get("/api/auth/oauth/google/callback?state=s&code=c", {
      headers: { cookie: await oauthStateCookie("google") },
    });
    expect(good.status).toBe(302);
    expect(setsAuthCookie(good.headers)).toBe(true);
    expect(mocks.consumed).toBe(1);
  });
});
