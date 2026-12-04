import { describe, expect, it } from "vitest";
import {
  AlertThrottle,
  OPS_ALERT_FINGERPRINT_WINDOW_MS,
  OPS_TEST_INCIDENT_MESSAGE,
  parseOpsAlertRecipients,
  redactText,
  renderAlertEmail,
  summariseForAlert,
} from "../../server/services/ops-alerts";

// Secret-looking fixtures are assembled at runtime so no literal matches a scanner pattern.
const PW_KEY = ["pass", "word="].join("");
const PW = ["Hun", "ter2", "!x"].join("");
const IBAN_SPACED = ["AE07", "0331", "2345", "6789", "0123", "456"].join(" ");
const IBAN_PLAIN = IBAN_SPACED.replace(/ /g, "");
const CARD = ["4111", "1111", "1111", "1111"].join("-");

describe("ops alert throttle", () => {
  it("allows one alert per fingerprint per 15 minutes", () => {
    const t = new AlertThrottle();
    const t0 = 1_000_000;
    expect(t.tryAcquire("a", t0).ok).toBe(true);
    expect(t.tryAcquire("a", t0 + 60_000)).toEqual({ ok: false, reason: "fingerprint" });
    expect(t.tryAcquire("b", t0 + 60_000).ok).toBe(true);
    expect(t.tryAcquire("a", t0 + OPS_ALERT_FINGERPRINT_WINDOW_MS + 1).ok).toBe(true);
  });

  it("caps the total per hour for real alerts", () => {
    const t = new AlertThrottle(OPS_ALERT_FINGERPRINT_WINDOW_MS, 3);
    const t0 = 5_000_000;
    for (let i = 0; i < 3; i++) expect(t.tryAcquire(`f${i}`, t0 + i).ok).toBe(true);
    expect(t.tryAcquire("f9", t0 + 10)).toEqual({ ok: false, reason: "global_cap" });
    expect(t.tryAcquire("f9", t0 + 60 * 60 * 1000 + 5).ok).toBe(true);
  });

  it("drills skip the fingerprint window and never use the real-alert cap", () => {
    const t = new AlertThrottle(OPS_ALERT_FINGERPRINT_WINDOW_MS, 1, 500, 2);
    expect(t.tryAcquire("x", 1, true).ok).toBe(true);
    expect(t.tryAcquire("x", 2, true).ok).toBe(true);
    expect(t.tryAcquire("x", 3, true)).toEqual({ ok: false, reason: "drill_cap" });
    // the real cap (1) is still untouched
    expect(t.tryAcquire("real", 4).ok).toBe(true);
    expect(t.tryAcquire("real2", 5)).toEqual({ ok: false, reason: "global_cap" });
  });

  it("releasing a slot restores the fingerprint and the global count", () => {
    const t = new AlertThrottle(OPS_ALERT_FINGERPRINT_WINDOW_MS, 1);
    const a = t.tryAcquire("a", 1);
    if (!a.ok) throw new Error("expected a slot");
    expect(t.tryAcquire("a", 2).ok).toBe(false);
    t.release(a.token);
    const again = t.tryAcquire("a", 3);
    expect(again.ok).toBe(true); // same fingerprint and the single global slot are free again
  });

  it("evicts the least recently used fingerprint beyond the bound", () => {
    const t = new AlertThrottle(OPS_ALERT_FINGERPRINT_WINDOW_MS, 1000, 2);
    t.tryAcquire("a", 1);
    t.tryAcquire("b", 2);
    t.tryAcquire("c", 3); // evicts a
    expect(t.tryAcquire("a", 4).ok).toBe(true);
    expect(t.tryAcquire("c", 5)).toEqual({ ok: false, reason: "fingerprint" });
  });
});

describe("ops alert recipients", () => {
  it("parses, trims, lower-cases, dedupes and drops invalid entries", () => {
    expect(
      parseOpsAlertRecipients(" Ops@Example.com, oncall@example.com,ops@example.com,nope, ")
    ).toEqual(["ops@example.com", "oncall@example.com"]);
    expect(parseOpsAlertRecipients("")).toEqual([]);
    expect(parseOpsAlertRecipients(undefined)).toEqual([]);
  });
});

describe("ops alert content", () => {
  const params = `Fatima Al Mansoori, +971 50 123 4567, ${IBAN_SPACED}, ${CARD}, 100 2345 6789 0003`;
  function drizzleLike() {
    const e = new Error(
      `Failed query: insert into contacts (name, phone) values ($1, $2)
params: ${params}, ${PW_KEY}${PW}, https://app.test/reset/abc123`
    );
    e.name = "DrizzleQueryError";
    (e as { cause?: unknown }).cause = new Error(`duplicate key for ${params}`);
    e.stack = [
      `DrizzleQueryError: ${e.message}`,
      String.raw`    at saveContact (C:\Users\someone\app\server\routes\contacts.ts:10:5)`,
      "    at second (/srv/app/server/storage/x.ts:20:1)",
    ].join("\n");
    return e;
  }

  it("never puts the error message, params or secrets in the subject or body", () => {
    const s = summariseForAlert(
      drizzleLike(),
      { method: "POST", route: "/api/contacts", requestId: "req-12345678", code: "INTERNAL_ERROR" },
      new Date("2026-12-04T10:00:00Z"),
      { COMMIT_SHA: "abc123" } as NodeJS.ProcessEnv
    );
    const mail = renderAlertEmail(s, false);
    const all = `${mail.subject}
${mail.text}
${mail.html}`;
    for (const leak of [
      "Fatima",
      "Mansoori",
      "+971",
      "50 123",
      "AE07",
      "0331",
      "4111",
      "100 2345",
      PW,
      PW_KEY,
      "reset/abc",
      "/reset/",
      "Failed query",
      "someone",
      "insert into",
    ]) {
      expect(all, leak).not.toContain(leak);
    }
    expect(mail.text).toContain("Error: DrizzleQueryError");
    expect(mail.text).toContain("Where: POST /api/contacts");
    expect(mail.text).toContain("Code: INTERNAL_ERROR");
    expect(mail.text).toContain("Request id: req-12345678");
    expect(mail.text).toContain("Revision: abc123");
    expect(mail.text).toContain("Time (UTC): 2026-12-04T10:00:00.000Z");
    expect(s.frames.join("\n")).toContain("saveContact server/routes/contacts.ts:10");
  });

  it("does not treat a message line that starts with 'at ' as a stack frame", () => {
    const leak = `at Fatima Al Mansoori office, call +971 50 123 4567, IBAN ${IBAN_SPACED}`;
    const msg = `Failed query: select 1\nparams: Meet\n${leak}\nat Fatima Al Mansoori (office.ts:1:1)`;
    const e = new Error(msg, { cause: new Error("inner") });
    e.name = "DrizzleQueryError";
    e.stack = `DrizzleQueryError: ${msg}\n    at realFn (/srv/app/server/routes/x.ts:5:7)`;
    const s = summariseForAlert(e, { route: "/api/x" });
    const mail = renderAlertEmail(s, false);
    const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
    for (const v of ["Fatima", "Mansoori", "+971", "123 4567", "AE07", "0331", "office"]) {
      expect(all, v).not.toContain(v);
    }
    expect(s.frames).toEqual(["realFn server/routes/x.ts:5"]);
  });

  it("reports no frames, not junk, when the stack has no recognisable frame", () => {
    const e = new Error("x");
    e.stack = "Error: x\n    at some free text with a phone +971 50 123 4567\n    at <anonymous>";
    const s = summariseForAlert(e);
    expect(s.frames).toEqual([]);
    const mail = renderAlertEmail(s, false);
    expect(mail.text).toContain("Top frames: none recognised");
    expect(mail.text).not.toContain("+971");
    expect(summariseForAlert("plain string").frames).toEqual([]);
  });

  it("emits only a validated function name", () => {
    const e = new Error("x");
    e.stack =
      "Error: x\n    at new Weird Name (/srv/app/server/a.ts:1:2)\n    at async ok.fn (file:///srv/app/shared/b.ts:3:4)";
    expect(summariseForAlert(e).frames).toEqual(["server/a.ts:1", "ok.fn shared/b.ts:3"]);
  });

  it("fails closed when the message header cannot be located in the stack", () => {
    const e = new Error("Failed query\nparams: Meet");
    // A stack whose line endings were rewritten, so the message is not found verbatim.
    e.stack = `Error: Failed query\r\nparams: Meet\r\n    at Fatima.Al.Mansoori (/app/server/jane.doe@customer.ae/${IBAN_PLAIN}.ts:971501234567:1)`;
    const s = summariseForAlert(e, { route: "/api/x" });
    expect(s.frames).toEqual([]);
    const mail = renderAlertEmail(s, false);
    const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
    for (const v of ["Fatima", "Mansoori", "jane.doe", "customer.ae", "AE0703", "971501234567"]) {
      expect(all, v).not.toContain(v);
    }
    expect(mail.text).toContain("Top frames: none recognised");
  });

  it("rejects a crafted frame even with a located header (line cap, no @ outside node_modules)", () => {
    const e = new Error("x");
    e.stack =
      "Error: x\n    at f (/app/server/jane.doe@customer.ae/a.ts:1:1)\n    at g (/app/server/b.ts:971501234567:1)";
    expect(summariseForAlert(e).frames).toEqual([]);
  });

  it("still parses a scoped package frame, and a message-less error with a named header", () => {
    const e = new Error("x");
    e.stack = "Error: x\n    at run (/srv/app/node_modules/@scope/pkg/x.js:1:1)";
    expect(summariseForAlert(e).frames).toEqual(["run node_modules/@scope/pkg/x.js:1"]);
    const m = new Error("");
    m.stack = "Error\n    at h (/srv/app/server/c.ts:4:2)";
    expect(summariseForAlert(m).frames).toEqual(["h server/c.ts:4"]);
    m.stack = "    at h (/srv/app/server/c.ts:4:2)";
    expect(summariseForAlert(m).frames).toEqual([]);
  });

  it("allows a message only for the fixed strings, and not when the error has a cause", () => {
    expect(summariseForAlert(new Error(OPS_TEST_INCIDENT_MESSAGE)).message).toBe(
      OPS_TEST_INCIDENT_MESSAGE
    );
    expect(summariseForAlert(new Error("Email outbox row dead")).message).toBe(
      "Email outbox row dead"
    );
    expect(summariseForAlert(new Error("boom for jane@x.test")).message).toBe("");
    const withCause = new Error(OPS_TEST_INCIDENT_MESSAGE, { cause: new Error("x") });
    expect(summariseForAlert(withCause).message).toBe("");
    expect(summariseForAlert({ value: ["s3", "cr3t", "-value"].join("") }).message).toBe("");
  });

  it("ignores a hostile error name, code and request id", () => {
    const e = new Error("x");
    e.name = "<script>alert(1)</script>";
    const s = summariseForAlert(e, { code: "bad code <b>", requestId: "a b" });
    expect(s.errorName).toBe("Error");
    expect(s.code).toBeNull();
    expect(s.requestId).toBeNull();
  });

  it("labels a drill and fingerprints by error name plus where", () => {
    const e = new Error("t");
    e.name = "OpsTestIncident";
    const a = summariseForAlert(e, { jobName: "j1" });
    const b = summariseForAlert(e, { jobName: "j2" });
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(a.where).toBe("job:j1");
    expect(renderAlertEmail(a, true).subject.startsWith("[TEST] ")).toBe(true);
  });

  it("redactText caps length", () => {
    expect(redactText("a ".repeat(500)).length).toBeLessThanOrEqual(160);
  });
});
