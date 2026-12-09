/**
 * T-788: the socket handshake tries its credentials in order (cookie, handshake auth token,
 * Bearer) like HTTP authenticateRequest after T-721, so a stale access cookie beside a valid
 * handshake token no longer refuses the connection. socket.io is mocked only to capture the
 * io.use middleware; the middleware itself is the real one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Mw = (socket: unknown, next: (err?: Error) => void) => Promise<void>;
const captured = vi.hoisted(() => ({ mw: null as unknown }));
const authenticate = vi.hoisted(() => vi.fn());

vi.mock("socket.io", () => ({
  Server: class {
    use(fn: unknown) {
      captured.mw = fn;
    }
    on() {}
  },
}));
vi.mock("../../server/config/env", () => ({
  getEnv: () => ({}),
  isProduction: () => false,
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/middleware/auth", () => ({ authenticateAccessToken: authenticate }));
vi.mock("../../server/middleware/security", () => ({ resolveAllowedOrigins: () => [] }));
vi.mock("../../server/config/logger", () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

const USER = { id: "u1" };
const ok = { user: USER, sessionId: "s1" };

function makeSocket(opts: { cookie?: string; auth?: string; bearer?: string }) {
  const rooms: string[] = [];
  return {
    rooms,
    data: {} as Record<string, unknown>,
    join: (r: string) => rooms.push(r),
    request: { headers: { cookie: opts.cookie } },
    handshake: {
      auth: opts.auth ? { token: opts.auth } : {},
      headers: { authorization: opts.bearer ? `Bearer ${opts.bearer}` : undefined },
    },
  };
}

async function run(opts: Parameters<typeof makeSocket>[0]) {
  const socket = makeSocket(opts);
  const errors: Array<Error | undefined> = [];
  await (captured.mw as Mw)(socket, (err) => errors.push(err));
  return { socket, error: errors[0] };
}

describe("T-788 socket credential fall-through", () => {
  beforeEach(async () => {
    authenticate.mockReset();
    authenticate.mockImplementation(async (token: string) =>
      token === "good" ? ok : { status: 401, code: "AUTH_FAILED", message: "no" }
    );
    const { initSocketServer } = await import("../../server/services/socket.service");
    initSocketServer({} as never);
  });

  it("accepts a valid handshake token beside a stale access cookie", async () => {
    const { socket, error } = await run({ cookie: "muhasib-access=stale", auth: "good" });
    expect(error).toBeUndefined();
    expect(socket.data.userId).toBe("u1");
    expect(socket.data.accessToken).toBe("good");
    expect(authenticate.mock.calls.map((c) => c[0])).toEqual(["stale", "good"]);
  });

  it("accepts a valid Bearer beside a stale cookie and a stale handshake token", async () => {
    const { socket, error } = await run({
      cookie: "muhasib-access=stale",
      auth: "stale2",
      bearer: "good",
    });
    expect(error).toBeUndefined();
    expect(socket.data.accessToken).toBe("good");
  });

  it("still refuses when every credential fails, and when there is none", async () => {
    const bad = await run({ cookie: "muhasib-access=stale", auth: "stale2" });
    expect(bad.error?.message).toBe("Invalid token");
    const none = await run({});
    expect(none.error?.message).toBe("Authentication required");
  });
});
