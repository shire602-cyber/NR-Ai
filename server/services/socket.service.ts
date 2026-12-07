import { Server as SocketServer } from "socket.io";
import type { Server as HttpServer } from "http";
import type { Request } from "express";
import { getEnv, isProduction } from "../config/env";
import { storage } from "../storage";
import jwt from "jsonwebtoken";
import { authenticateAccessToken } from "../middleware/auth";
import { resolveAllowedOrigins } from "../middleware/security";
import { registerSocketServer, sessionRoom, tokenRoom, userRoom } from "./socket-revocation";
import { hashToken } from "./auth-tokens.service";
import { getAccessTokenFromRequest, hasMalformedCookie } from "./auth-cookies.service";
import { createLogger } from "../config/logger";
import type { InsertNotification, Notification } from "../../shared/schema";
import { withNotificationCopy } from "../../shared/server-copy";

const log = createLogger("socket");

let io: SocketServer | null = null;

export function initSocketServer(httpServer: HttpServer): SocketServer {
  const allowedOrigins = resolveAllowedOrigins(getEnv(), isProduction());

  io = new SocketServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        log.warn({ origin }, "Blocked Socket.io connection from unauthorized origin");
        callback(new Error("Not allowed by CORS"), false);
      },
      methods: ["GET", "POST"],
      credentials: true,
    },
    path: "/socket.io",
  });

  io.use(async (socket, next) => {
    // Same credential order as HTTP (httpOnly cookie, then Bearer), plus the
    // explicit handshake auth token for non-browser clients.
    const authToken = (socket.handshake.auth as Record<string, unknown> | undefined)?.token;
    // A present but undecodable cookie is a bad credential, not a missing one (T-078).
    if (hasMalformedCookie(socket.request.headers.cookie)) {
      return next(new Error("Invalid token"));
    }
    const rawToken: string | null =
      getAccessTokenFromRequest(socket.request as Request) ||
      (typeof authToken === "string" && authToken ? authToken : null) ||
      socket.handshake.headers.authorization?.replace(/^Bearer /, "") ||
      null;

    if (!rawToken) {
      return next(new Error("Authentication required"));
    }

    try {
      const result = await authenticateAccessToken(rawToken);
      if ("code" in result) {
        return next(
          new Error(result.code === "USER_NOT_FOUND" ? "User not found" : "Invalid token")
        );
      }
      socket.data.userId = result.user.id;
      socket.data.sessionId = result.sessionId;
      // authenticateAccessToken has verified the signature; read exp only.
      const exp = (jwt.decode(rawToken) as { exp?: number } | null)?.exp;
      socket.data.expiresAtMs = typeof exp === "number" ? exp * 1000 : null;
      // Join the revoke rooms now. The re-check runs in the "connection" handler: during
      // io.use the socket is not yet in nsp.sockets, so disconnectSockets would skip it.
      socket.join(userRoom(result.user.id));
      if (result.sessionId) socket.join(sessionRoom(result.sessionId));
      socket.join(tokenRoom(hashToken(rawToken)));
      socket.data.accessToken = rawToken; // server-side only, for the re-check
      next();
    } catch (error) {
      log.error({ error }, "Socket authentication failed");
      next(new Error("Invalid token"));
    }
  });

  io.on("connection", async (socket) => {
    const userId = socket.data.userId as string;
    // The socket is registered and in its revoke rooms, so a revoke from here on
    // disconnects it. Re-check once to catch one that landed during the handshake.
    try {
      const again = await authenticateAccessToken(socket.data.accessToken as string);
      if ("code" in again) return void socket.disconnect(true);
    } catch (error) {
      log.error({ error }, "Socket re-check failed");
      return void socket.disconnect(true);
    }
    delete socket.data.accessToken;
    // Disconnected while the re-check was pending: do not create an orphaned timer.
    if (!socket.connected) return;
    log.debug({ userId }, "WebSocket client connected");

    // The credential was accepted at the handshake only; end the socket when
    // the access token it used expires. socket.io-client does not reconnect after a
    // server-side disconnect; useNotifications calls connect() once to pick up a fresh cookie.
    let expiryTimer: NodeJS.Timeout | null = null;
    const expiresAtMs = socket.data.expiresAtMs as number | null | undefined;
    if (expiresAtMs) {
      const delay = Math.min(Math.max(expiresAtMs - Date.now(), 0), 2_147_483_647);
      expiryTimer = setTimeout(() => socket.disconnect(true), delay);
      expiryTimer.unref();
    }

    socket.on("disconnect", () => {
      if (expiryTimer) clearTimeout(expiryTimer);
      log.debug({ userId }, "WebSocket client disconnected");
    });
  });

  registerSocketServer(io);
  log.info("Socket.io server initialized");
  return io;
}

export function getIO(): SocketServer | null {
  return io;
}

export async function createAndEmitNotification(data: InsertNotification): Promise<Notification> {
  const notification = await storage.createNotification(data);
  io?.to(`user:${data.userId}`).emit("notification:new", withNotificationCopy(notification));
  return notification;
}
