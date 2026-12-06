/**
 * T-pilot-support-route (tracker P10): every support path reaches the configurable support inbox
 * (SUPPORT_INBOX_EMAIL, default support@helloticked.com) through the durable outbox, EN and AR input.
 *  A) POST /api/marketing/demo-request  B) POST /api/public/enquiries  C) POST /api/feedback
 * "No provider" is the default harness (no RESEND_API_KEY/SMTP_*): the row is held as
 * blocked_no_provider and nothing is reported as sent. "Provider" uses a placeholder RESEND_API_KEY
 * plus an in-memory transport, so nothing leaves the machine.
 * The demo-request limiter (5 per window per IP) is shared by the file: keep POSTs to it <= 5
 * before the final rate-limit test.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { supportEmail } from "../../shared/marketing-brand";
import { useHarness } from "./harness";

const h = useHarness();
// Sensitive rows keep no body at rest (text_body is null); content is asserted on the transport.
const DEFAULT_INBOX = supportEmail;
const CUSTOM_INBOX = "pilot-support@example.test";

afterEach(async () => {
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
  delete process.env.RESEND_API_KEY;
  delete process.env.SUPPORT_INBOX_EMAIL;
});

async function anonPost(url: string, body: unknown) {
  const csrf = await h.anon.get("/api/csrf-token");
  const cookie = csrf.headers
    .getSetCookie()
    .map((v: string) => v.split(";")[0])
    .join("; ");
  return h.anon.post(url, body, { headers: { cookie, "x-csrf-token": csrf.body.csrfToken } });
}

type Row = {
  to_address: string;
  subject: string;
  category: string;
  status: string;
  reply_to: string | null;
  text_body: string | null;
};
const rowsFor = (category: string, replyTo?: string) =>
  h.sql<Row>(
    `SELECT to_address, subject, category, status, reply_to, text_body FROM email_outbox
     WHERE category = $1 AND ($2::text IS NULL OR reply_to = $2) ORDER BY created_at`,
    [category, replyTo ?? null]
  );

async function useTransport() {
  const { setEmailTransportOverride } = await import("../../server/outbox");
  const sent: any[] = [];
  setEmailTransportOverride({
    name: "test",
    async send(m: any) {
      sent.push(m);
      return { providerMessageId: `local-${sent.length}` };
    },
  });
  process.env.RESEND_API_KEY = "re_placeholder_not_real";
  return sent;
}

const SAMPLES = {
  en: { name: "Pilot Tester", message: "Pilot support: I cannot see my invoice list." },
  ar: { name: "مختبر تجريبي", message: "دعم تجريبي: لا أستطيع رؤية قائمة الفواتير." },
};
const demoBody = (lang: "en" | "ar", email: string, requestId = randomUUID()) => ({
  requestId,
  name: SAMPLES[lang].name,
  email,
  phone: "+971501234567",
  availability: SAMPLES[lang].message,
});
const enquiryBody = (lang: "en" | "ar", email: string) => ({
  requestId: randomUUID(),
  companyName: lang === "ar" ? "شركة الاختبار" : "Pilot Test LLC",
  contactName: SAMPLES[lang].name,
  email,
  language: lang,
  message: SAMPLES[lang].message,
});

describe("T-pilot-support-route", () => {
  for (const lang of ["en", "ar"] as const) {
    it(`A [${lang}] callback with no provider is stored, held and answered 202`, async () => {
      const email = `sr.${lang}.a1@pilot.test`;
      const body = demoBody(lang, email);
      const res = await anonPost("/api/marketing/demo-request", body);
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ accepted: true, delivered: false });
      if (lang === "en") {
        // A retry of the same requestId (idempotency key) must not create a second row.
        expect((await anonPost("/api/marketing/demo-request", body)).status).toBe(202);
      }
      const rows = await rowsFor("marketing-demo", email);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ to_address: DEFAULT_INBOX, status: "blocked_no_provider" });
    });

    it(`A [${lang}] callback with a provider goes to SUPPORT_INBOX_EMAIL with reply-to`, async () => {
      const sent = await useTransport();
      process.env.SUPPORT_INBOX_EMAIL = CUSTOM_INBOX;
      const email = `sr.${lang}.a2@pilot.test`;
      const res = await anonPost("/api/marketing/demo-request", demoBody(lang, email));
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ accepted: true, delivered: true });
      const rows = await rowsFor("marketing-demo", email);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ to_address: CUSTOM_INBOX, reply_to: email });
      expect(sent.at(-1).to).toBe(CUSTOM_INBOX);
      expect(sent.at(-1).replyTo ?? sent.at(-1).reply_to).toBe(email);
      expect(sent.at(-1).text).toContain(SAMPLES[lang].message);
    });

    it(`B [${lang}] enquiry with no provider notifies support (held) and answers 201`, async () => {
      const email = `sr.${lang}.b1@pilot.test`;
      const res = await anonPost("/api/public/enquiries", enquiryBody(lang, email));
      expect(res.status).toBe(201);
      expect(res.body.reference).toMatch(/^ENQ-/);
      const rows = await rowsFor("support-enquiry", email);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        to_address: DEFAULT_INBOX,
        status: "blocked_no_provider",
        reply_to: email,
      });
      expect(rows[0].subject).toContain(res.body.reference);
    });

    it(`B [${lang}] enquiry with a provider goes to SUPPORT_INBOX_EMAIL with reply-to`, async () => {
      const sent = await useTransport();
      process.env.SUPPORT_INBOX_EMAIL = CUSTOM_INBOX;
      const email = `sr.${lang}.b2@pilot.test`;
      const res = await anonPost("/api/public/enquiries", enquiryBody(lang, email));
      expect(res.status).toBe(201);
      const rows = await rowsFor("support-enquiry", email);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ to_address: CUSTOM_INBOX, reply_to: email });
      expect(sent.at(-1).to).toBe(CUSTOM_INBOX);
      expect(sent.at(-1).text).toContain(res.body.reference);
    });

    it(`C [${lang}] feedback with no provider notifies support (held) and answers 200`, async () => {
      const t = await h.createTenant();
      const res = await t.as.post("/api/feedback", {
        feedbackType: "bug",
        category: "invoices",
        title: lang === "ar" ? "طلب دعم" : "Support request",
        message: SAMPLES[lang].message,
        allowContact: true,
        contactEmail: t.email,
      });
      expect(res.status, res.text).toBe(200);
      const rows = await rowsFor("support-feedback", t.email);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ to_address: DEFAULT_INBOX, status: "blocked_no_provider" });
      expect(rows[0].subject).toContain(res.body.id);
    });
  }

  it("C feedback with a provider goes to SUPPORT_INBOX_EMAIL; no contact means no reply-to", async () => {
    const sent = await useTransport();
    process.env.SUPPORT_INBOX_EMAIL = CUSTOM_INBOX;
    const t = await h.createTenant();
    const res = await t.as.post("/api/feedback", {
      feedbackType: "other",
      message: SAMPLES.ar.message,
      allowContact: false,
      contactEmail: t.email,
    });
    expect(res.status, res.text).toBe(200);
    expect(sent.at(-1).to).toBe(CUSTOM_INBOX);
    expect(sent.at(-1).text).toContain(`Feedback id: ${res.body.id}`);
    expect(sent.at(-1).text).toContain("Category: -");
    expect(sent.at(-1).text).toContain(`User id: ${t.user.id}`);
    expect(sent.at(-1).text).toContain(`Company id: ${t.company.id}`);
    expect(sent.at(-1).replyTo ?? sent.at(-1).reply_to ?? null).toBeNull();
  });

  it("the limiter still answers 429 after 5 requests", async () => {
    // Five demo-request POSTs were made above (en retry included): the window is spent, so the
    // next call is limited and stores nothing.
    const email = "sr.en.limited@pilot.test";
    const res = await anonPost("/api/marketing/demo-request", demoBody("en", email));
    expect(res.status).toBe(429);
    expect(await rowsFor("marketing-demo", email)).toHaveLength(0);
  });
});
