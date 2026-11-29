/**
 * T-071: WebSocket handshakes use the same credential checks as HTTP
 * authenticateRequest (httpOnly cookie, access-type token, blacklist,
 * tokenVersion, active session). Server modules are imported inside the test
 * because server/db.ts reads DATABASE_URL at import time.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { io as connect, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

let server: http.Server;
let url: string;
const open: Socket[] = [];

beforeAll(async () => {
  const { initSocketServer } = await import("../../server/services/socket.service");
  server = http.createServer();
  initSocketServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const s of open) s.close();
  const { getIO } = await import("../../server/services/socket.service");
  await new Promise<void>((resolve) => {
    const io = getIO();
    if (io) void io.close(() => resolve());
    else server.close(() => resolve());
  });
});

function attempt(opts: {
  cookie?: string;
  token?: string;
  origin?: string;
}): Promise<{ ok: boolean; socket: Socket; error?: string }> {
  return new Promise((resolve) => {
    const socket = connect(url, {
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      auth: opts.token ? { token: opts.token } : {},
      extraHeaders: {
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
        ...(opts.origin ? { origin: opts.origin } : {}),
      },
    });
    open.push(socket);
    socket.on("connect", () => resolve({ ok: true, socket }));
    socket.on("connect_error", (err) => resolve({ ok: false, socket, error: err.message }));
  });
}

const cookieFor = async (token: string) => {
  const { accessCookieName } = await import("../../server/services/auth-cookies.service");
  return `${accessCookieName()}=${encodeURIComponent(token)}`;
};

describe("T-071 socket authentication", () => {
  it("accepts the httpOnly access cookie and delivers notifications", async () => {
    const t = await h.createTenant();
    const r = await attempt({ cookie: await cookieFor(t.token) });
    expect(r.ok).toBe(true);

    const got = new Promise<any>((resolve) => r.socket.on("notification:new", resolve));
    const { createAndEmitNotification } = await import("../../server/services/socket.service");
    await createAndEmitNotification({
      userId: t.user.id,
      companyId: t.company.id,
      type: "system",
      title: "Hello",
      message: "Socket cookie auth",
    } as any);
    const payload = await got;
    expect(payload.userId).toBe(t.user.id);
  });

  it("still accepts auth.token", async () => {
    const t = await h.createTenant();
    expect((await attempt({ token: t.token })).ok).toBe(true);
  });

  it("rejects no credential", async () => {
    const r = await attempt({});
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Authentication required");
  });

  it("rejects a refresh token", async () => {
    const t = await h.createTenant();
    const refresh = jwt.sign(
      { userId: t.user.id, email: t.email, type: "refresh" },
      process.env.JWT_SECRET!,
      { expiresIn: "1h" }
    );
    expect((await attempt({ cookie: await cookieFor(refresh) })).ok).toBe(false);
    expect((await attempt({ token: refresh })).ok).toBe(false);
  });

  it("rejects a blacklisted token", async () => {
    const t = await h.createTenant();
    const { blacklistToken } = await import("../../server/services/auth-tokens.service");
    await blacklistToken(t.token);
    expect((await attempt({ cookie: await cookieFor(t.token) })).ok).toBe(false);
  });

  it("rejects a token after tokenVersion is bumped", async () => {
    const t = await h.createTenant();
    expect((await attempt({ token: t.token })).ok).toBe(true);
    await h.sql(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [t.user.id]);
    expect((await attempt({ token: t.token })).ok).toBe(false);
  });

  it("rejects a token whose session was revoked", async () => {
    const t = await h.createTenant();
    const sid = (jwt.decode(t.token) as { sid?: string }).sid;
    expect(sid).toBeTruthy();
    await h.sql(`UPDATE refresh_sessions SET revoked_at = now() WHERE id = $1`, [sid]);
    expect((await attempt({ cookie: await cookieFor(t.token) })).ok).toBe(false);
  });
});

describe("T-078 socket hardening", () => {
  it("refuses a foreign Origin even with a valid cookie", async () => {
    const t = await h.createTenant();
    const r = await attempt({ cookie: await cookieFor(t.token), origin: "https://evil.example" });
    expect(r.ok).toBe(false);
  });

  it("accepts an allowed Origin with a valid cookie", async () => {
    const t = await h.createTenant();
    const r = await attempt({ cookie: await cookieFor(t.token), origin: "http://localhost:5173" });
    expect(r.ok).toBe(true);
  });

  it("answers a malformed cookie with Invalid token instead of hanging", async () => {
    const r = await attempt({ cookie: "x=%E0%A4%A" });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Invalid token");
  });

  it("normalises the origin allow-list (trailing slash, CORS_ORIGIN extras)", async () => {
    const { resolveAllowedOrigins } = await import("../../server/middleware/security");
    const list = resolveAllowedOrigins(
      { FRONTEND_URL: "https://app.example.com/", CORS_ORIGIN: "https://b.example.com/x, junk" },
      true
    );
    expect(list).toEqual(["https://app.example.com", "https://b.example.com"]);
  });

  it("disconnects an open socket when its session is revoked (logout path)", async () => {
    const t = await h.createTenant();
    const sid = (jwt.decode(t.token) as { sid?: string }).sid!;
    const r = await attempt({ cookie: await cookieFor(t.token) });
    expect(r.ok).toBe(true);
    const gone = new Promise<string>((resolve) => r.socket.on("disconnect", resolve));
    const { revokeRefreshSession } = await import("../../server/services/auth-tokens.service");
    await revokeRefreshSession(sid, { userId: t.user.id });
    expect(await gone).toBe("io server disconnect");
    expect((await attempt({ cookie: await cookieFor(t.token) })).ok).toBe(false);
  });

  it("disconnects a socket whose token has no sid when the token is blacklisted", async () => {
    const t = await h.createTenant();
    const noSid = jwt.sign({ userId: t.user.id, type: "access", tv: 0 }, process.env.JWT_SECRET!, {
      expiresIn: 600,
    });
    const r = await attempt({ token: noSid });
    expect(r.ok).toBe(true);
    const gone = new Promise<string>((resolve) => r.socket.on("disconnect", resolve));
    const { blacklistToken } = await import("../../server/services/auth-tokens.service");
    await blacklistToken(noSid);
    expect(await gone).toBe("io server disconnect");
    expect((await attempt({ token: noSid })).ok).toBe(false);
  });

  it("disconnects every socket of a user on a tokenVersion bump", async () => {
    const t = await h.createTenant();
    const a = await attempt({ cookie: await cookieFor(t.token) });
    const b = await attempt({ token: t.token });
    expect(a.ok && b.ok).toBe(true);
    const wait = (s: Socket) => new Promise<string>((resolve) => s.on("disconnect", resolve));
    const both = Promise.all([wait(a.socket), wait(b.socket)]);
    const { revokeAllUserTokens } = await import("../../server/services/auth-tokens.service");
    await revokeAllUserTokens(t.user.id);
    expect(await both).toEqual(["io server disconnect", "io server disconnect"]);
    expect((await attempt({ cookie: await cookieFor(t.token) })).ok).toBe(false);
    expect((await attempt({ token: t.token })).ok).toBe(false);
  });

  it("disconnects a socket when its access token expires", async () => {
    const t = await h.createTenant();
    const short = jwt.sign({ userId: t.user.id, type: "access", tv: 0 }, process.env.JWT_SECRET!, {
      expiresIn: 2,
    });
    const r = await attempt({ token: short });
    expect(r.ok).toBe(true);
    const gone = new Promise<string>((resolve) => r.socket.on("disconnect", resolve));
    expect(await gone).toBe("io server disconnect");
  }, 15_000);
});
