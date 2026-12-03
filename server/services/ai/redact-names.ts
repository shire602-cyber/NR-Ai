// Names to mask in AI prompts when AI_REDACT_PII is enabled: the company's customers, customer
// contacts and vendors. Used by the central AI client factory (getAI in ai.routes.ts) so no
// caller has to remember to pass names. Tenant-scoped by company id; nothing here is logged.

import { eq } from "drizzle-orm";
import { db } from "../../db";
import { vendors } from "../../../shared/schema";
import { storage } from "../../storage";

const MAX_NAMES = 2000;

export async function loadCompanyRedactNames(companyId: string | null): Promise<string[]> {
  if (!companyId) return [];
  const names = new Set<string>();
  const add = (v: string | null | undefined) => {
    const t = v?.trim();
    if (t && t.length >= 3) names.add(t);
  };
  const [contacts, vendorRows] = await Promise.all([
    storage.getCustomerContactsByCompanyId(companyId),
    db
      .select({ name: vendors.name, nameAr: vendors.nameAr })
      .from(vendors)
      .where(eq(vendors.companyId, companyId))
      .limit(MAX_NAMES),
  ]);
  for (const c of contacts) {
    add(c.name);
    add(c.nameAr);
    add(c.contactPerson);
  }
  for (const v of vendorRows) {
    add(v.name);
    add(v.nameAr);
  }
  return [...names].slice(0, MAX_NAMES);
}
