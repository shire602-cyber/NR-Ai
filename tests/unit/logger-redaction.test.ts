import { describe, expect, it } from "vitest";
import { createLoggerForTest } from "../../server/config/logger";

function capture() {
  const lines: string[] = [];
  const log = createLoggerForTest({ write: (chunk: string) => void lines.push(chunk) });
  return { log, last: () => JSON.parse(lines[lines.length - 1]) };
}

describe("logger redaction", () => {
  it("censors sensitive keys at the top level and one and two levels deep", () => {
    const { log, last } = capture();
    log.info({
      password: "p0",
      user: { password: "p1", iban: "AE070331234567890123456", name: "kept" },
      payload: { account: { accountNumber: "123456789", token: "t2", apiKey: "k2" } },
      req: { headers: { authorization: "Bearer abc", cookie: "sid=1", accept: "json" } },
    });
    const out = last();
    expect(out.password).toBe("[REDACTED]");
    expect(out.user.password).toBe("[REDACTED]");
    expect(out.user.iban).toBe("[REDACTED]");
    expect(out.user.name).toBe("kept");
    expect(out.payload.account.accountNumber).toBe("[REDACTED]");
    expect(out.payload.account.token).toBe("[REDACTED]");
    expect(out.payload.account.apiKey).toBe("[REDACTED]");
    expect(out.req.headers.authorization).toBe("[REDACTED]");
    expect(out.req.headers.cookie).toBe("[REDACTED]");
    expect(out.req.headers.accept).toBe("json");
  });

  it("censors authorization and cookie in nested header objects", () => {
    const { log, last } = capture();
    log.info({ res: { headers: { authorization: "x", cookie: "y", "content-type": "a" } } });
    const out = last();
    expect(out.res.headers.authorization).toBe("[REDACTED]");
    expect(out.res.headers.cookie).toBe("[REDACTED]");
    expect(out.res.headers["content-type"]).toBe("a");
  });
});
