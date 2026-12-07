import { describe, expect, it } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  accessCookieName,
  getAccessTokenFromRequest,
  hasMalformedCookie,
  parseCookieHeader,
} from "../../server/services/auth-cookies.service";

describe("T-648 malformed cookie percent-escapes", () => {
  it("parseCookieHeader does not throw and keeps later cookies", () => {
    const parsed = parseCookieHeader("a=%E0%A4%A; token=x");
    expect(parsed.token).toBe("x");
    expect(parsed.a).toBe("%E0%A4%A");
  });

  it("hasMalformedCookie flags undecodable escapes only", () => {
    expect(hasMalformedCookie("x=%E0%A4%A")).toBe(true);
    expect(hasMalformedCookie("a=1; t=a%20b")).toBe(false);
    expect(hasMalformedCookie(undefined)).toBe(false);
  });

  it("still decodes well-formed values", () => {
    expect(parseCookieHeader("t=a%20b").t).toBe("a b");
  });

  it("a request with a malformed cookie is not a 500", async () => {
    const app = express();
    app.get("/probe", (req, res) => {
      res.json({ token: getAccessTokenFromRequest(req) });
    });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/probe`, {
        headers: { Cookie: `bad=%E0%A4%A; ${accessCookieName()}=tok123` },
      });
      expect(res.status).toBe(200);
      expect((await res.json()).token).toBe("tok123");
    } finally {
      server.close();
    }
  });
});
