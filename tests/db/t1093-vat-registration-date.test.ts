/**
 * T-1093: changing a company from not VAT registered to registered needs its registration date.
 * Only that change is refused: a company already registered without a date keeps saving, and the
 * rule (isVatRegistered: anything but "Non-registered" counts as registered) is not redefined.
 * Every route that can write taxRegistrationType goes through storage.updateCompany, so the
 * check is exercised on each route here.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.FIRM_EXTERNAL_PRACTICES = "true";

const h = useHarness();

async function row(companyId: string) {
  const [r] = await h.sql<{ type: string | null; day: string | null }>(
    `SELECT tax_registration_type AS type, tax_registration_date::date::text AS day
       FROM companies WHERE id = $1`,
    [companyId]
  );
  return r;
}

async function setState(companyId: string, type: string | null, date: string | null) {
  await h.sql(
    `UPDATE companies SET tax_registration_type = $2, tax_registration_date = $3::timestamp WHERE id = $1`,
    [companyId, type, date]
  );
}

type Write = (t: Tenant, body: Record<string, unknown>) => Promise<{ status: number; body: any }>;

const OWNER_ROUTES: Array<[string, Write]> = [
  ["PATCH /api/companies/:id", (t, b) => t.as.patch(`/api/companies/${t.company.id}`, b)],
  ["PUT /api/companies/:id", (t, b) => t.as.put(`/api/companies/${t.company.id}`, b)],
  [
    "PATCH /api/companies/:id/preferences",
    (t, b) => t.as.patch(`/api/companies/${t.company.id}/preferences`, b),
  ],
  [
    "PATCH /api/admin/companies/:id",
    (t, b) => t.as.patch(`/api/admin/companies/${t.company.id}`, b),
  ],
  ["PATCH /api/admin/clients/:id", (t, b) => t.as.patch(`/api/admin/clients/${t.company.id}`, b)],
];

describe.each(OWNER_ROUTES)("T-1093 %s", (_label, write) => {
  const tenant = () => h.createTenant({ isAdmin: true, userType: "admin" });

  it("refuses Non-registered to registered without a date, naming the field", async () => {
    const t = await tenant();
    await setState(t.company.id, "Non-registered", null);
    const r = await write(t, { taxRegistrationType: "Standard" });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.code).toBe("VAT_REGISTRATION_DATE_REQUIRED");
    expect(r.body.details).toMatchObject({ field: "taxRegistrationDate" });
    expect(await row(t.company.id)).toEqual({ type: "Non-registered", day: null });
  });

  it("refuses a blank type (registered by the app's rule) and an explicit null date", async () => {
    const t = await tenant();
    await setState(t.company.id, "Non-registered", null);
    expect((await write(t, { taxRegistrationType: "" })).status).toBe(400);
    const cleared = await write(t, { taxRegistrationType: "Flat Rate", taxRegistrationDate: null });
    expect(cleared.status).toBe(400);
    expect(await row(t.company.id)).toEqual({ type: "Non-registered", day: null });
  });

  it("accepts the change with a date and stores the plain calendar day", async () => {
    const t = await tenant();
    await setState(t.company.id, "non-registered ", null);
    const r = await write(t, {
      taxRegistrationType: "Standard",
      taxRegistrationDate: "2026-03-05",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await row(t.company.id)).toEqual({ type: "Standard", day: "2026-03-05" });
  });

  it("accepts the change when a date is already stored", async () => {
    const t = await tenant();
    await setState(t.company.id, "Non-registered", "2025-01-02");
    const r = await write(t, { taxRegistrationType: "Standard" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await row(t.company.id)).toEqual({ type: "Standard", day: "2025-01-02" });
  });

  it("lets an already registered company with no date save unrelated and type edits", async () => {
    for (const type of [null, "Standard", "Flat Rate"]) {
      const t = await tenant();
      await setState(t.company.id, type, null);
      const unrelated = await write(t, { industry: "Retail" });
      expect(unrelated.status, JSON.stringify(unrelated.body)).toBe(200);
      const same = await write(t, { taxRegistrationType: "Other" });
      expect(same.status, JSON.stringify(same.body)).toBe(200);
      expect((await row(t.company.id)).day).toBeNull();
    }
  });

  it("does not stop a company staying Non-registered, or a Non-registered edit without a date", async () => {
    const t = await tenant();
    await setState(t.company.id, "Non-registered", null);
    const r = await write(t, { taxRegistrationType: "Non-registered", industry: "Retail" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});

describe("T-1093 firm client edit (PUT /api/firm/clients/:id)", () => {
  async function firmClient() {
    const staff = await h.createTenant({ firmRole: "firm_owner", emailVerified: true });
    const created = await staff.as.post("/api/firm/clients", { name: `Client ${Date.now()}` });
    expect(created.status, created.text).toBe(201);
    return { staff, id: created.body.id as string };
  }

  it("refuses the change without a date, accepts it with one, keeps undated registered saves", async () => {
    const { staff, id } = await firmClient();
    await setState(id, "Non-registered", null);
    const refused = await staff.as.put(`/api/firm/clients/${id}`, {
      taxRegistrationType: "Standard",
    });
    expect(refused.status, refused.text).toBe(400);
    expect(refused.body.code).toBe("VAT_REGISTRATION_DATE_REQUIRED");
    const ok = await staff.as.put(`/api/firm/clients/${id}`, {
      taxRegistrationType: "Standard",
      taxRegistrationDate: "2026-07-01",
    });
    expect(ok.status, ok.text).toBe(200);
    expect(await row(id)).toEqual({ type: "Standard", day: "2026-07-01" });

    await setState(id, "Standard", null);
    const unrelated = await staff.as.put(`/api/firm/clients/${id}`, { industry: "Trading" });
    expect(unrelated.status, unrelated.text).toBe(200);
  });
});

describe("T-1093 creation and other writers are not the change", () => {
  it("creates a company registered with no date (sign-up, import, sample data keep working)", async () => {
    const t = await h.createTenant({});
    const r = await t.as.post("/api/companies", {
      name: `Registered ${Date.now()}`,
      taxRegistrationType: "Standard",
    });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  });

  it("the e-invoicing settings save still works on a registered undated company", async () => {
    const t = await h.createTenant({});
    await setState(t.company.id, "Standard", null);
    const r = await t.as.put(`/api/companies/${t.company.id}/einvoicing/settings`, {
      tradeLicenceNo: "TL-1",
    });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  });

  it("two concurrent saves cannot both pass: the stored row decides under the lock", async () => {
    const t = await h.createTenant({});
    await setState(t.company.id, "Non-registered", null);
    const [a, b] = await Promise.all([
      t.as.patch(`/api/companies/${t.company.id}`, { taxRegistrationType: "Standard" }),
      t.as.patch(`/api/companies/${t.company.id}`, {
        taxRegistrationType: "Standard",
        taxRegistrationDate: "2026-02-01",
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await row(t.company.id)).toEqual({ type: "Standard", day: "2026-02-01" });
  });
});
