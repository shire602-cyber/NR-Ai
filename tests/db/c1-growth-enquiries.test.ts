/**
 * C1 public enquiry API: validation, honeypot, rate limit, consent and no email to the visitor (only a support-inbox notification).
 */
import { enquiryReference } from "../../shared/enquiry-reference";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

// A small window so the rate limit can be exercised; set before the app is built.
process.env.RL_PUBLIC_ENQUIRY_MAX = "12";

import { useHarness } from "./harness";

const h = useHarness();
const URL = "/api/public/enquiries";

const valid = (over: Record<string, unknown> = {}) => ({
  requestId: randomUUID(),
  companyName: "Enquiry Trading LLC",
  contactName: "Eva Enquiry",
  email: `eva.${randomUUID().slice(0, 6)}@enquiry.test`,
  jurisdiction: "Dubai",
  ...over,
});

async function enquire(body: unknown) {
  // The public form fetches a CSRF token first (anonymous cookie + header), like every public POST.
  const csrf = await h.anon.get("/api/csrf-token");
  const cookie = csrf.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  return h.anon.post(URL, body, { headers: { cookie, "x-csrf-token": csrf.body.csrfToken } });
}

const count = async (table: string) =>
  Number((await h.sql(`SELECT COUNT(*)::int AS n FROM ${table}`))[0].n);

describe("[C1] public enquiries", () => {
  it("[C1] a post without a CSRF token is refused", async () => {
    const res = await h.anon.post(URL, valid());
    expect(res.status).toBe(403);
    expect(await count("growth_prospects")).toBe(0);
  });

  it("[C1] a valid enquiry creates a prospect and touch, returns a reference and emails nobody but the support inbox", async () => {
    const outboxBefore = await count("email_outbox");
    const body = valid({ marketingConsent: true, language: "ar", partnerRef: "claimed-partner" });
    const res = await enquire(body);
    expect(res.status, res.text).toBe(201);
    expect(res.body.received).toBe(true);
    expect(res.body.reference).toMatch(/^ENQ-[0-9A-F]{10}$/);
    const [{ id: touchId }] = await h.sql(`SELECT id FROM growth_prospect_touches`);
    expect(res.body.reference).toBe(enquiryReference(touchId));
    const touch = (
      await h.sql(`SELECT source, external_id, is_primary FROM growth_prospect_touches`)
    )[0];
    expect(touch).toMatchObject({
      source: "inbound_form",
      external_id: body.requestId,
      is_primary: true,
    });
    const prospect = (
      await h.sql(`SELECT original_source, language, partner_ref FROM growth_prospects`)
    )[0];
    expect(prospect).toMatchObject({
      original_source: "inbound_form",
      language: "ar",
      partner_ref: null,
    });
    const contact = (
      await h.sql(`SELECT consent_state, consent_source FROM growth_prospect_contacts`)
    )[0];
    expect(contact).toMatchObject({ consent_state: "opted_in", consent_source: "inbound_form" });
    // Exactly one outbox row, to the support inbox; nothing is addressed to the visitor.
    expect(await count("email_outbox")).toBe(outboxBefore + 1);
    expect(
      await h.sql(`SELECT 1 FROM email_outbox WHERE to_address = $1`, [body.email])
    ).toHaveLength(0);
    // The honeypot, captcha token and server-owned data are never stored in the payload.
    const payload = JSON.stringify(
      (await h.sql(`SELECT payload FROM growth_prospect_touches`))[0].payload
    );
    expect(payload).not.toContain("captcha");
    expect(payload).not.toContain("website");
  });

  it("[C1] consent is stored only when the box is ticked", async () => {
    for (const marketingConsent of [undefined, false]) {
      const body = valid({
        companyName: `No Consent ${String(marketingConsent)} LLC`,
        ...(marketingConsent === undefined ? {} : { marketingConsent }),
      });
      const res = await enquire(body);
      expect(res.status, res.text).toBe(201);
      const c = (
        await h.sql(
          `SELECT consent_state, consent_at FROM growth_prospect_contacts WHERE email_normalized = $1`,
          [body.email]
        )
      )[0];
      expect(c).toMatchObject({ consent_state: "none", consent_at: null });
    }
  });

  it("[C1] validation messages are bilingual and nothing is stored", async () => {
    const before = await count("growth_prospects");
    const res = await enquire({ companyName: "A", contactName: "", email: "nope" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    const all = JSON.stringify(res.body.fields);
    expect(all).toContain("Enter your company name");
    expect(all).toMatch(/[؀-ۿ]/);
    expect(all).toContain("Enter a valid email address");
    const trn = await enquire(valid({ trn: "123" }));
    expect(trn.status).toBe(400);
    expect(trn.body.code).toBe("GROWTH_TRN_INVALID");
    const extra = await enquire(valid({ companyId: randomUUID(), stage: "activated" }));
    expect(extra.status).toBe(400);
    expect(await count("growth_prospects")).toBe(before);
  });

  it("[C1] a filled honeypot is rejected and stores nothing", async () => {
    const before = {
      p: await count("growth_prospects"),
      t: await count("growth_prospect_touches"),
    };
    const res = await enquire(valid({ website: "http://spam.test" }));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("ENQUIRY_REJECTED");
    expect({
      p: await count("growth_prospects"),
      t: await count("growth_prospect_touches"),
    }).toEqual(before);
  });

  it("[C1] the same requestId is idempotent and does not reveal an existing company", async () => {
    const body = valid({ companyName: "Idempotent Enquiry LLC", licenceId: "IDEM-1" });
    const a = await enquire(body);
    const b = await enquire(body);
    const c = await enquire({ ...body, requestId: randomUUID() });
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
    expect(b.body.reference).toBe(a.body.reference);
    expect(Object.keys(c.body).sort()).toEqual(["received", "reference"]);
    const n = await h.sql(
      `SELECT 1 FROM growth_prospects WHERE legal_name = 'Idempotent Enquiry LLC'`
    );
    expect(n).toHaveLength(1);
  });

  it("[C1] the per-IP rate limit stops floods with 429", async () => {
    // The earlier tests in this file spent part of the budget (12 requests per window here).
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      statuses.push((await enquire(valid({ companyName: `Flood ${i} LLC` }))).status);
    }
    expect(statuses).toContain(429);
    const limited = await enquire(valid());
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe("RATE_LIMITED");
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });
});
