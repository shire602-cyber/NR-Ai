/**
 * QUOTE-DUBAI-DAY (follow-up to #275): a quote is valid through its whole Dubai expiry day, the
 * document-chasing overdue days are calendar days on the Dubai day, and the value-ops "upcoming"
 * window runs from Dubai today through today + 30 days inclusive. Expiry dates are stored either
 * as a Dubai day boundary (20:00Z the day before) or as a UTC midnight. The old quote check
 * (`expiry < now - 1 day`) let a UTC-midnight quote be accepted until 04:00 Dubai the day after
 * its expiry day and expired a 20:00Z one at a different time.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();

// 06:00Z = 10:00 in Dubai on 1 April 2026.
const MID_DAY_DUBAI = "2026-04-01T06:00:00.000Z";

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

async function portalSession(t: Tenant) {
  const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name: "Quote Day Customer",
    email: "qd@example.com",
  });
  expect(c.status, c.text).toBeLessThan(300);
  const link = await t.as.post("/api/portal/generate-access", { contactId: c.body.id });
  expect(link.status, link.text).toBe(200);
  return { contactId: c.body.id as string, token: link.body.token as string };
}

async function sentQuote(t: Tenant, contactId: string, n: string, expiry: string) {
  const q = await h.sql(
    `INSERT INTO quotes (company_id, number, customer_name, contact_id, date, expiry_date, status, total)
     VALUES ($1, $2, 'Quote Day Customer', $3, '2026-03-01', $4, 'sent', 525) RETURNING id`,
    [t.company.id, n, contactId, expiry]
  );
  return q[0].id as string;
}

describe("QUOTE-DUBAI-DAY: quote expiry on the Dubai day", () => {
  it("accepts a quote expiring today (either storage) and refuses one that expired yesterday", async () => {
    const t = await h.createTenant({ emailVerified: true });
    restore = freezeTime(MID_DAY_DUBAI);
    const { contactId, token } = await portalSession(t);
    const respond = (id: string) =>
      h.anon.post(`/api/portal/${token}/quotes/${id}/respond`, {
        decision: "accepted",
        signerName: "Fatima Buyer",
      });

    // Expires 1 April: stored at 20:00Z the day before, and at UTC midnight.
    const todayBoundary = await sentQuote(t, contactId, "QT-1", "2026-03-31T20:00:00Z");
    const todayUtc = await sentQuote(t, contactId, "QT-2", "2026-04-01T00:00:00Z");
    // Expired 31 March: same two storage forms.
    const yesterdayBoundary = await sentQuote(t, contactId, "QT-3", "2026-03-30T20:00:00Z");
    const yesterdayUtc = await sentQuote(t, contactId, "QT-4", "2026-03-31T00:00:00Z");

    for (const id of [todayBoundary, todayUtc]) {
      const ok = await respond(id);
      expect(ok.status, ok.text).toBe(200);
      expect(ok.body.status).toBe("accepted");
    }
    for (const id of [yesterdayBoundary, yesterdayUtc]) {
      const late = await respond(id);
      expect(late.status, late.text).toBe(409);
      const [row] = await h.sql(`SELECT status FROM quotes WHERE id = $1`, [id]);
      expect(row.status).toBe("sent");
    }
  });

  it("a quote expiring today expires once the Dubai day rolls over", async () => {
    const t = await h.createTenant({ emailVerified: true });
    // 00:30 Dubai on 2 April (20:30Z on 1 April).
    restore = freezeTime("2026-04-01T20:30:00.000Z");
    const { contactId, token } = await portalSession(t);
    const id = await sentQuote(t, contactId, "QT-5", "2026-04-01T00:00:00Z");
    const late = await h.anon.post(`/api/portal/${token}/quotes/${id}/respond`, {
      decision: "accepted",
      signerName: "Fatima Buyer",
    });
    expect(late.status, late.text).toBe(409);
  });
});

describe("QUOTE-DUBAI-DAY: value-ops upcoming window", () => {
  it("includes Dubai today + 30 days and excludes the day after, whichever way it is stored", async () => {
    const t = await h.createTenant({ emailVerified: true });
    const { uaeOverdueCutoff, uaeUpcomingWindowEnd } = await import("../../server/utils/date");
    const { complianceCalendar } = await import("../../shared/schema");
    const { db } = await import("../../server/db");
    const { and, eq, sql } = await import("drizzle-orm");
    const ev = (date: string, desc: string) =>
      h.sql(
        `INSERT INTO compliance_calendar (company_id, event_type, description, event_date, status)
         VALUES ($1, 'vat', $2, $3, 'upcoming')`,
        [t.company.id, desc, date]
      );
    await ev("2026-04-01T00:00:00Z", "today (utc midnight)");
    await ev("2026-03-31T20:00:00Z", "today (dubai boundary)");
    await ev("2026-05-01T00:00:00Z", "in window, utc midnight");
    await ev("2026-04-30T20:00:00Z", "in window, dubai boundary");
    await ev("2026-05-02T00:00:00Z", "outside, utc midnight");
    await ev("2026-05-01T20:00:00Z", "outside, dubai boundary");
    await ev("2026-03-31T00:00:00Z", "yesterday (overdue, not upcoming)");

    const rows = await db
      .select({ description: complianceCalendar.description })
      .from(complianceCalendar)
      .where(
        and(
          eq(complianceCalendar.companyId, t.company.id),
          sql`${complianceCalendar.status} = 'upcoming' and ${complianceCalendar.eventDate} >= ${uaeOverdueCutoff(new Date(MID_DAY_DUBAI))} and ${complianceCalendar.eventDate} < ${uaeUpcomingWindowEnd(new Date(MID_DAY_DUBAI), 30)}`
        )
      );
    expect(rows.map((r: { description: string }) => r.description).sort()).toEqual([
      "in window, dubai boundary",
      "in window, utc midnight",
      "today (dubai boundary)",
      "today (utc midnight)",
    ]);
  });
});
