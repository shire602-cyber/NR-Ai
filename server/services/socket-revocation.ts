/**
 * Disconnect live WebSockets when their credential is revoked. Credentials are
 * checked at the handshake only, so logout, session revoke and a tokenVersion
 * bump must also drop sockets that are already open.
 *
 * This module has no dependency on socket.io or the auth middleware, so the
 * auth services can import it without a cycle. socket.service registers the
 * server on start-up; until then every call is a no-op.
 */
interface DisconnectableServer {
  in(room: string): { disconnectSockets(close?: boolean): void };
}

let target: DisconnectableServer | null = null;

export function registerSocketServer(server: DisconnectableServer | null): void {
  target = server;
}

export const userRoom = (userId: string) => `user:${userId}`;
export const sessionRoom = (sessionId: string) => `session:${sessionId}`;
/** Keyed on the access token hash (tokens carry no jti), so a logout without a sid still reaches the socket. */
export const tokenRoom = (tokenHash: string) => `token:${tokenHash}`;

export function disconnectUserSockets(userId: string): void {
  target?.in(userRoom(userId)).disconnectSockets(true);
}

export function disconnectTokenSockets(tokenHash: string): void {
  target?.in(tokenRoom(tokenHash)).disconnectSockets(true);
}

export function disconnectSessionSockets(sessionId: string): void {
  target?.in(sessionRoom(sessionId)).disconnectSockets(true);
}
