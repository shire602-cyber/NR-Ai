import { describe, expect, it } from "vitest";
import {
  AlertThrottle,
  OPS_ALERT_FINGERPRINT_WINDOW_MS,
  parseOpsAlertRecipients,
  redactText,
  renderAlertEmail,
  summariseForAlert,
} from "../../server/services/ops-alerts";

describe("ops alert throttle", () => {
  it("allows one alert per fingerprint per 15 minutes", () => {
    const t = new AlertThrottle();
    const t0 = 1_000_000;
    expect(t.tryAcquire("a", t0).ok).toBe(true);
    expect(t.tryAcquire("a", t0 + 60_000)).toEqual({ ok: false, reason: "fingerprint" });
    expect(t.tryAcquire("b", t0 + 60_000).ok).toBe(true);
    expect(t.tryAcquire("a", t0 + OPS_ALERT_FINGERPRINT_WINDOW_MS + 1).ok).toBe(true);
  });

  it("caps the total per hour, even when the fingerprint window is bypassed", () => {
    const t = new AlertThrottle(OPS_ALERT_FINGERPRINT_WINDOW_MS, 3);
    const t0 = 5_000_000;
    for (let i = 0; i < 3; i++) expect(t.tryAcquire(`f${i}`, t0 + i).ok).toBe(true);
    expect(t.tryAcquire("f9", t0 + 10)).toEqual({ ok: false, reason: "global_cap" });
    expect(t.tryAcquire("f0", t0 + 10, true)).toEqual({ ok: false, reason: "global_cap" });
    expect(t.tryAcquire("f9", t0 + 60 * 60 * 1000 + 5).ok).toBe(true);
  });

  it("bypassing the fingerprint window lets a repeat through under the cap", () => {
    const t = new AlertThrottle();
    expect(t.tryAcquire("x", 1).ok).toBe(true);
    expect(t.tryAcquire("x", 2, true).ok).toBe(true);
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

describe("ops alert redaction", () => {
  const secretBearer = "Bearer abcdefghijklmnopqrstuvwxyz0123456789";
  const err = new Error(
    `insert failed for jane.doe@customer.ae iban AE070331234567890123456 ${secretBearer} at https://x.test/cb?token=SECRET123`
  );
  err.stack = [
    `Error: insert failed for jane.doe@customer.ae`,
    `    at saveInvoice (C:\\Users\\someone\\Projects\\app\\server\\routes\\invoices.ts:10:5)`,
    `    at /home/runner/work/app/app/server/storage/x.ts:20:1`,
    `    at third (/srv/app/node_modules/express/lib/router.js:1:1)`,
    `    at fourth (/srv/app/server/never.ts:9:9)`,
  ].join("\n");

  it("keeps no address, token, long number, query string or user path in the email", () => {
    const s = summariseForAlert(
      err,
      { method: "POST", route: "/api/x" },
      new Date("2026-12-04T10:00:00Z"),
      {
        COMMIT_SHA: "abc123",
      } as NodeJS.ProcessEnv
    );
    const mail = renderAlertEmail(s, false);
    const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
    expect(all).not.toContain("jane.doe");
    expect(all).not.toContain("customer.ae");
    expect(all).not.toContain("AE0703");
    expect(all).not.toContain("abcdefghijklmnop");
    expect(all).not.toContain("SECRET123");
    expect(all).not.toContain("someone");
    expect(all).not.toContain("/home/runner");
    expect(all).not.toContain("never.ts"); // only the first 3 frames
    expect(s.frames).toHaveLength(3);
    expect(mail.text).toContain("Revision: abc123");
    expect(mail.text).toContain("Time (UTC): 2026-12-04T10:00:00.000Z");
    expect(mail.text).toContain("POST /api/x");
  });

  it("does not echo a non-Error value or a hostile error name", () => {
    const e = new Error("x");
    e.name = "<script>alert(1)</script>";
    expect(summariseForAlert(e).errorName).toBe("Error");
    expect(summariseForAlert({ secret: "s3cr3t-value" }).message).toBe("");
  });

  it("labels a drill and fingerprints by error name plus where", () => {
    const e = new Error("t");
    e.name = "OpsTestIncident";
    const a = summariseForAlert(e, { jobName: "j1" });
    const b = summariseForAlert(e, { jobName: "j2" });
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(a.where).toBe("job:j1");
    expect(renderAlertEmail(a, true).subject).toMatch(/^\[TEST\] /);
  });

  it("redactText caps length", () => {
    expect(redactText("a ".repeat(500)).length).toBeLessThanOrEqual(160);
  });
});
