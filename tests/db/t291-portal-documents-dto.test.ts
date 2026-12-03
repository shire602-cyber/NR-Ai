/**
 * T-291 (S5-SEC-6): the signed-in customer portal's document routes return a safe DTO, never the
 * raw `documents` row (no storage key, file url, hash, staff user id, company or contact ids...).
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

const SAFE_KEYS = [
  "category",
  "createdAt",
  "expiryDate",
  "fileName",
  "fileSize",
  "id",
  "mimeType",
  "name",
  "nameAr",
  "received",
  "source",
];

const INTERNAL_KEYS = [
  "description",
  "storageKey",
  "fileUrl",
  "sha256",
  "uploadedBy",
  "tags",
  "reminderDays",
  "reminderSent",
  "currentVersion",
  "deletedBy",
  "deletedAt",
  "contactId",
  "isArchived",
  "companyId",
  "updatedAt",
];

describe("T-291 portal documents DTO", () => {
  it("GET and POST return only the safe fields; another contact still sees []", async () => {
    const staff = await h.createTenant({ emailVerified: true });
    const customer = await h.createSecondTenant();
    const mk = async (name: string) => {
      const c = await staff.as.post(`/api/companies/${staff.company.id}/customer-contacts`, {
        name,
        email: `${name.toLowerCase().replace(/\W/g, "")}@example.test`,
        emirate: "dubai",
      });
      expect(c.status, c.text).toBeLessThan(300);
      return c.body.id as string;
    };
    const mine = await mk("Doc Customer");
    const other = await mk("Other Customer");
    const [account] = await h.sql(
      `INSERT INTO customer_portal_accounts (user_id, company_id, contact_id)
       VALUES ($1, $2, $3) RETURNING id`,
      [customer.user.id, staff.company.id, mine]
    );

    // A staff-shared document for this contact, uploaded by a staff user.
    await h.sql(
      `INSERT INTO documents (company_id, name, category, file_url, file_name, file_size, mime_type,
         uploaded_by, storage_key, sha256, contact_id, source)
       VALUES ($1, 'Shared by staff', 'contract', '/api/documents/x/download', 'shared.pdf', 10,
         'application/pdf', $2, 'k/shared.pdf', 'abc123', $3, 'staff')`,
      [staff.company.id, staff.user.id, mine]
    );

    const scope = { headers: { "X-Portal-Account": account.id } };
    const list = await customer.as.get("/api/client-portal/documents", scope);
    expect(list.status, list.text).toBe(200);
    expect(list.body).toHaveLength(1);

    const form = new FormData();
    form.append("name", "Customer upload");
    form.append("file", new Blob(["customer bytes"], { type: "text/plain" }), "upload.txt");
    const post = await fetch(h.baseUrl + "/api/client-portal/documents", {
      method: "POST",
      body: form,
      headers: { Authorization: `Bearer ${customer.token}`, "X-Portal-Account": account.id },
    });
    expect(post.status).toBe(201);
    const created = await post.json();

    const after = await customer.as.get("/api/client-portal/documents", scope);
    expect(after.body).toHaveLength(2);

    for (const doc of [...after.body, created]) {
      expect(Object.keys(doc).sort()).toEqual(SAFE_KEYS);
      for (const key of INTERNAL_KEYS) expect(doc, key).not.toHaveProperty(key);
      expect(typeof doc.received).toBe("boolean");
    }
    expect(created).toMatchObject({ name: "Customer upload", source: "customer_portal" });
    expect(created.received).toBe(true);
    const text = JSON.stringify([after.body, created]);
    expect(text).not.toContain(staff.user.id);
    expect(text).not.toContain(staff.company.id);
    expect(text).not.toContain(mine);

    // Another contact of the same company has none of these.
    const stranger = await h.createSecondTenant();
    const [otherAccount] = await h.sql(
      `INSERT INTO customer_portal_accounts (user_id, company_id, contact_id)
       VALUES ($1, $2, $3) RETURNING id`,
      [stranger.user.id, staff.company.id, other]
    );
    const empty = await stranger.as.get("/api/client-portal/documents", {
      headers: { "X-Portal-Account": otherAccount.id },
    });
    expect(empty.status, empty.text).toBe(200);
    expect(empty.body).toEqual([]);
  });
});
