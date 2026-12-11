/**
 * P10 support-route proof (local only, no real mail). Three in-product routes, EN and AR:
 *  A) POST /api/marketing/demo-request  (public "request a callback" form) -> email to support@ticked.ae
 *  B) POST /api/public/enquiries        (public enquiry form)              -> growth tables, no email
 *  C) POST /api/feedback                (signed-in /feedback page)         -> user_feedback, no email
 * The "provider absent" case is the default harness (no RESEND_API_KEY/SMTP_*). The "provider present"
 * case uses setEmailTransportOverride with an in-memory transport: nothing leaves the machine.
 * Install: copy to tests/db/p10-support-request.test.ts, run `npx vitest run --config vitest.db.config.ts <file>`
 * (use the DB test config the repo's `npm run test:db` uses).
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const EVIDENCE = process.env.P10_EVIDENCE_FILE;
const log: Record<string, unknown>[] = [];
function record(entry: Record<string, unknown>) {
  log.push({ at: new Date().toISOString(), ...entry });
  if (EVIDENCE) fs.writeFileSync(EVIDENCE, JSON.stringify(log, null, 2));
}

afterEach(async () => {
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
  delete process.env.RESEND_API_KEY;
});

async function anonPost(url: string, body: unknown) {
  const csrf = await h.anon.get("/api/csrf-token");
  const cookie = csrf.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  return h.anon.post(url, body, { headers: { cookie, "x-csrf-token": csrf.body.csrfToken } });
}
const outboxTo = (addr: string) =>
  h.sql<{ to_address: string; subject: string; category: string; status: string; reply_to: string | null }>(
    `SELECT to_address, subject, category, status, reply_to FROM email_outbox WHERE to_address = $1 ORDER BY created_at`,
    [addr]
  );
const outboxCount = async () => Number((await h.sql(`SELECT COUNT(*)::int n FROM email_outbox`))[0].n);

const SAMPLES = {
  en: { name: "Pilot Tester", message: "Pilot support: I cannot see my invoice list." },
  ar: { name: "مختبر تجريبي", message: "دعم تجريبي: لا أستطيع رؤية قائمة الفواتير." },
};

describe("P10 support request routes", () => {
  for (const lang of ["en", "ar"] as const) {
    it(`A1 [${lang}] demo-request with NO provider`, async () => {
      const before = await outboxCount();
      const res = await anonPost("/api/marketing/demo-request", {
        requestId: randomUUID(),
        name: SAMPLES[lang].name,
        email: `p10.${lang}@pilot.test`,
        phone: "+971501234567",
        availability: SAMPLES[lang].message,
      });
      const after = await outboxCount();
      record({ case: `A1-${lang}-no-provider`, status: res.status, body: res.body, outboxDelta: after - before });
      // Expected by the brief: row addressed to support. Observed (documented gap): 503 and no row.
      expect(res.status).toBe(503);
      expect(after - before).toBe(0);
    });

    it(`A2 [${lang}] demo-request with an in-memory transport`, async () => {
      const { setEmailTransportOverride } = await import("../../server/outbox");
      const sent: any[] = [];
      setEmailTransportOverride({
        name: "test",
        async send(m: any) {
          sent.push(m);
          return { providerMessageId: `local-${sent.length}` };
        },
      });
      // hasEmailProvider() reads env only (marketing.routes.ts:40), so a placeholder key opens the gate; the
      // transport override means the Resend SDK is never called.
      process.env.RESEND_API_KEY = "re_placeholder_not_real";
      const email = `p10.${lang}.a2@pilot.test`;
      const res = await anonPost("/api/marketing/demo-request", {
        requestId: randomUUID(),
        name: SAMPLES[lang].name,
        email,
        phone: "+971501234567",
        availability: SAMPLES[lang].message,
      });
      const rows = (await outboxTo("support@ticked.ae")).filter((r) => r.reply_to === email);
      record({ case: `A2-${lang}-test-transport`, status: res.status, rows, transportCalls: sent.length, transportTo: sent.map((m) => m.to) });
      expect(res.status).toBe(202);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ to_address: "support@ticked.ae", category: "marketing-demo" });
      expect(sent[0].to).toBe("support@ticked.ae");
      expect(sent[0].text).toContain(SAMPLES[lang].message);
    });

    it(`B [${lang}] public enquiry stores a touch and sends nothing`, async () => {
      const before = await outboxCount();
      const res = await anonPost("/api/public/enquiries", {
        requestId: randomUUID(),
        companyName: lang === "ar" ? "شركة الاختبار" : "Pilot Test LLC",
        contactName: SAMPLES[lang].name,
        email: `p10.${lang}.b@pilot.test`,
        language: lang,
        message: SAMPLES[lang].message,
      });
      const touches = await h.sql(`SELECT COUNT(*)::int n FROM growth_prospect_touches`);
      record({ case: `B-${lang}-enquiry`, status: res.status, body: res.body, touchesTotal: touches[0].n, outboxDelta: (await outboxCount()) - before });
      expect(res.status).toBe(201);
      expect((await outboxCount()) - before).toBe(0);
    });

    it(`C [${lang}] signed-in feedback lands in user_feedback and notifies nobody`, async () => {
      const t = await h.createTenant();
      const before = await outboxCount();
      const res = await t.as.post("/api/feedback", {
        feedbackType: "bug",
        title: lang === "ar" ? "طلب دعم" : "Support request",
        message: SAMPLES[lang].message,
        allowContact: true,
        contactEmail: t.email,
      });
      const rows = await h.sql(`SELECT user_id, feedback_type, status, message FROM user_feedback WHERE user_id = $1`, [t.user.id]);
      record({ case: `C-${lang}-feedback`, status: res.status, rows, outboxDelta: (await outboxCount()) - before });
      expect(res.status, res.text).toBe(200);
      expect(rows).toHaveLength(1);
      expect(rows[0].message).toBe(SAMPLES[lang].message);
      expect((await outboxCount()) - before).toBe(0);
    });
  }
});
