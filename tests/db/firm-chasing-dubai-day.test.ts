/**
 * Follow-up to #277: the firm review queue's 14-day "due soon" window runs from Dubai today to
 * today + 14 inclusive by calendar day, and a quote with no expiry date never expires.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness } from "./harness";

const h = useHarness();

// 06:00Z = 10:00 in Dubai on 1 April 2026.
const MID_DAY_DUBAI = "2026-04-01T06:00:00.000Z";

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe("FIRM-DUBAI-DAY: review queue due-soon window", () => {
  it("includes a document due 15 April and excludes one due 16 April, in either storage form", async () => {
    const t = await h.createTenant({ emailVerified: true });
    const { buildFirmReviewQueue } = await import("../../server/services/firm-value-ops.service");
    const doc = (due: string, desc: string) =>
      h.sql(
        `INSERT INTO document_requirements (company_id, document_type, description, due_date, status)
         VALUES ($1, 'trade_license', $2, $3, 'pending')`,
        [t.company.id, desc, due]
      );
    await doc("2026-04-15T00:00:00Z", "15th utc midnight");
    await doc("2026-04-14T20:00:00Z", "15th dubai boundary");
    await doc("2026-04-16T00:00:00Z", "16th utc midnight");
    await doc("2026-04-15T20:00:00Z", "16th dubai boundary");

    const items = await buildFirmReviewQueue([t.company.id], new Date(MID_DAY_DUBAI));
    const docs = items
      .filter((i: { kind: string }) => i.kind === "document_request")
      .map((i: { explanation: string }) => i.explanation)
      .sort();
    expect(docs).toEqual(["15th dubai boundary", "15th utc midnight"]);
  });
});

describe("FIRM-DUBAI-DAY: quote with no expiry date", () => {
  it("is never expired: the customer can accept it", async () => {
    const t = await h.createTenant({ emailVerified: true });
    restore = freezeTime(MID_DAY_DUBAI);
    const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
      name: "No Expiry Customer",
      email: "ne@example.com",
    });
    expect(c.status, c.text).toBeLessThan(300);
    const link = await t.as.post("/api/portal/generate-access", { contactId: c.body.id });
    expect(link.status, link.text).toBe(200);
    const q = await h.sql(
      `INSERT INTO quotes (company_id, number, customer_name, contact_id, date, expiry_date, status, total)
       VALUES ($1, 'QT-NOEXP', 'No Expiry Customer', $2, '2026-01-01', NULL, 'sent', 525) RETURNING id`,
      [t.company.id, c.body.id]
    );
    const ok = await h.anon.post(`/api/portal/${link.body.token}/quotes/${q[0].id}/respond`, {
      decision: "accepted",
      signerName: "Fatima Buyer",
    });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.status).toBe("accepted");
  });
});
