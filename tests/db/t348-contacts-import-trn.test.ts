/**
 * T-348: the customer contact bulk import validates the TRN with the one UAE rule and never
 * wipes a stored TRN when a re-import row carries none.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-348 contact import TRN", () => {
  it("validates TRNs, keeps a stored TRN on re-import and normalises forms", async () => {
    const t = await h.createTenant();
    const base = `/api/companies/${t.company.id}/customer-contacts`;
    const trnByEmail = async (email: string) => {
      const rows = await h.sql<{ trn_number: string | null }>(
        `SELECT trn_number FROM customer_contacts WHERE email = $1 AND company_id = $2`,
        [email, t.company.id]
      );
      return rows.length === 0 ? "no-row" : rows[0].trn_number;
    };

    // Valid TRN, then a re-import without one: the stored TRN stays.
    const first = await t.as.post(`${base}/import`, {
      contacts: [{ name: "Co", email: "co@example.com", trnNumber: "100765432100003" }],
    });
    expect(first.status, first.text).toBe(200);
    expect(first.body).toMatchObject({ created: 1, updated: 0, skipped: 0 });
    const again = await t.as.post(`${base}/import`, {
      contacts: [{ name: "Co", email: "co@example.com" }],
    });
    expect(again.status, again.text).toBe(200);
    expect(again.body).toMatchObject({ created: 0, updated: 1, skipped: 0 });
    expect(await trnByEmail("co@example.com")).toBe("100765432100003");

    // Invalid TRN: skipped, named in the error, nothing stored.
    const bad = await t.as.post(`${base}/import`, {
      contacts: [{ name: "Bad Co", email: "bad@example.com", trnNumber: "123" }],
    });
    expect(bad.status, bad.text).toBe(200);
    expect(bad.body).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect(bad.body.errors.join(" ")).toContain("bad@example.com");
    expect(await trnByEmail("bad@example.com")).toBe("no-row");

    // An invalid TRN on an existing contact is skipped too and the stored one is untouched.
    const badUpdate = await t.as.post(`${base}/import`, {
      contacts: [{ name: "Co", email: "co@example.com", trnNumber: "123" }],
    });
    expect(badUpdate.body).toMatchObject({ updated: 0, skipped: 1 });
    expect(await trnByEmail("co@example.com")).toBe("100765432100003");

    // Spaced form is stored as digits.
    const spaced = await t.as.post(`${base}/import`, {
      contacts: [{ name: "Spaced", email: "sp@example.com", trnNumber: "100 1234 5678 9003" }],
    });
    expect(spaced.body).toMatchObject({ created: 1, skipped: 0 });
    expect(await trnByEmail("sp@example.com")).toBe("100123456789003");

    // Arabic-Indic digits.
    const arabic = await t.as.post(`${base}/import`, {
      contacts: [{ name: "Arabic", email: "ar@example.com", trnNumber: "١٠٠٧٦٥٤٣٢١٠٠٠٠٣" }],
    });
    expect(arabic.body).toMatchObject({ created: 1, skipped: 0 });
    expect(await trnByEmail("ar@example.com")).toBe("100765432100003");
  });
});
