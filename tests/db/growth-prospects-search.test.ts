/**
 * T-050: the internal prospect list `q` filter also finds a prospect by its ENQ reference (resolved
 * through the inbound_form touch id) and by contact email, without returning any email.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

process.env.RL_PUBLIC_ENQUIRY_MAX = "500";

import { useHarness } from "./harness";

const h = useHarness();
const G = "/api/internal/growth";

async function enquire(body: unknown) {
  const csrf = await h.anon.get("/api/csrf-token");
  const cookie = csrf.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  return h.anon.post("/api/public/enquiries", body, {
    headers: { cookie, "x-csrf-token": csrf.body.csrfToken },
  });
}

describe("[T-050] prospect search by ENQ reference and contact email", () => {
  it("[T-050] finds by reference and by email in any case, finds nothing otherwise, returns no email", async () => {
    const a = await h.createTenant({ name: "SearchAdmin", isAdmin: true });
    const email = `Finder.${randomUUID().slice(0, 6)}@Search.test`;
    const res = await enquire({
      requestId: randomUUID(),
      companyName: "Zyxwv Holdings LLC",
      contactName: "Find Er",
      email,
      jurisdiction: "Dubai",
    });
    expect(res.status, res.text).toBe(201);
    const reference: string = res.body.reference;
    expect(reference).toMatch(/^ENQ-[0-9A-F]{10}$/);

    // A second, unrelated prospect that must never match.
    const other = await enquire({
      requestId: randomUUID(),
      companyName: "Other Traders LLC",
      contactName: "Oth Er",
      email: `other.${randomUUID().slice(0, 6)}@elsewhere.test`,
      jurisdiction: "Dubai",
    });
    expect(other.status, other.text).toBe(201);

    const list = async (q: string) => {
      const r = await a.as.get(`${G}/prospects?q=${encodeURIComponent(q)}`);
      expect(r.status, r.text).toBe(200);
      return r.body;
    };

    for (const q of [reference, reference.toLowerCase(), `  ${reference}  `]) {
      const body = await list(q);
      expect(body.total, q).toBe(1);
      expect(body.prospects[0].legalName).toBe("Zyxwv Holdings LLC");
    }
    for (const q of [email, email.toLowerCase(), email.toUpperCase()]) {
      const body = await list(q);
      expect(body.total, q).toBe(1);
      expect(body.prospects[0].legalName).toBe("Zyxwv Holdings LLC");
      expect(body.prospects[0].contactCount).toBe(1);
      // Matched, never returned.
      expect(JSON.stringify(body).toLowerCase()).not.toContain("search.test");
      expect(Object.keys(body.prospects[0]).some((k) => /email/i.test(k))).toBe(false);
    }

    expect((await list("ENQ-0000000000")).total).toBe(0);
    expect((await list("nobody@nowhere.test")).total).toBe(0);
    expect((await list("   ")).total).toBe(2);
  });
});
