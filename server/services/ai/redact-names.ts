// Names to mask in AI prompts when AI_REDACT_PII is enabled: the company's customers, customer
// contacts and vendors. Used by the central AI client factory (getAI in ai.routes.ts) so no
// caller has to remember to pass names. Tenant-scoped by company id; nothing here is logged.
// No cap: the caller keeps only the names that occur in the prompt (namesPresentInMessages).

import { eq } from "drizzle-orm";
import { db } from "../../db";
import { DomainError } from "../../errors";
import { customerContacts, vendors } from "../../../shared/schema";

export async function loadCompanyRedactNames(companyId: string | null): Promise<string[]> {
  // Fail closed (T-434): with no company there is no name list to mask with, and an empty list
  // would send customer and vendor names unmasked. The caller gets a 400 COMPANY_REQUIRED (the
  // usage meter and receipt extraction pass it through), so nothing reaches the provider.
  if (!companyId) throw new DomainError("COMPANY_REQUIRED", 400, undefined, "Company ID required");
  const names = new Set<string>();
  const add = (v: string | null | undefined) => {
    const t = v?.trim();
    if (t && t.length >= 3) names.add(t);
  };
  // Name columns only, every customer (active or not) and every vendor of this company.
  const [customerRows, vendorRows] = await Promise.all([
    db
      .select({
        name: customerContacts.name,
        nameAr: customerContacts.nameAr,
        contactPerson: customerContacts.contactPerson,
      })
      .from(customerContacts)
      .where(eq(customerContacts.companyId, companyId)),
    db
      .select({ name: vendors.name, nameAr: vendors.nameAr })
      .from(vendors)
      .where(eq(vendors.companyId, companyId)),
  ]);
  for (const c of customerRows) {
    add(c.name);
    add(c.nameAr);
    add(c.contactPerson);
  }
  for (const v of vendorRows) {
    add(v.name);
    add(v.nameAr);
  }
  return [...names];
}
