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
}): Promise<{ ok: boolean; socket: Socket; error?: string }> {
  return new Promise((resolve) => {
    const socket = connect(url, {
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      auth: opts.token ? { token: opts.token } : {},
      extraHeaders: opts.cookie ? { cookie: opts.cookie } : {},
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
