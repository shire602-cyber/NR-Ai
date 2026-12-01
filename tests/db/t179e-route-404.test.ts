/**
 * T-179 batch 5: the in-route company guards of auto-reconcile, inventory, document-versions, ocr,
 * payment-links and backups answered 403 "Access denied" for a company the caller cannot reach,
 * which tells a stranger the company exists. Tenancy rule: another tenant's company is a 404, never
 * a 403. Each guard now answers 404 "Company not found", byte-identical to a random-UUID company.
 * Actors tried: a plain member of another company, an unassigned NR firm_admin, a platform admin.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

interface Call {
  label: string;
  method: "get" | "post" | "patch" | "put" | "delete";
  path: (companyId: string) => string;
  body?: (companyId: string) => unknown;
}

const DOC = randomUUID();

const CALLS: Call[] = [
  // auto-reconcile.routes.ts
  {
    label: "auto-reconcile",
    method: "post",
    path: (c) => `/api/companies/${c}/auto-reconcile`,
    body: () => ({}),
  },
  {
    label: "auto-reconcile apply",
    method: "post",
    path: (c) => `/api/companies/${c}/auto-reconcile/apply`,
    body: () => ({
      matches: [{ bankTransactionId: DOC, matchedType: "invoice", matchedId: DOC }],
    }),
  },
  // inventory.routes.ts
  {
    label: "inventory settings",
    method: "get",
    path: (c) => `/api/companies/${c}/inventory/settings`,
  },
  {
    label: "inventory movements",
    method: "get",
    path: (c) => `/api/companies/${c}/inventory-movements`,
  },
  // document-versions.routes.ts
  {
    label: "document versions",
    method: "get",
    path: (c) => `/api/companies/${c}/document-versions/invoice/${DOC}`,
  },
  {
    label: "document versions diff",
    method: "get",
    path: (c) => `/api/companies/${c}/document-versions/invoice/${DOC}/diff`,
  },
  // payment-links.routes.ts
  {
    label: "online payments status",
    method: "get",
    path: (c) => `/api/companies/${c}/online-payments/status`,
  },
  {
    label: "invoice payment links",
    method: "get",
    path: (c) => `/api/companies/${c}/invoices/${DOC}/payment-links`,
  },
  // backups.routes.ts
  { label: "backups list", method: "get", path: (c) => `/api/companies/${c}/backups` },
  { label: "backups manifest", method: "get", path: (c) => `/api/companies/${c}/backups/manifest` },
  { label: "backups schedule", method: "get", path: (c) => `/api/companies/${c}/backups/schedule` },
  // ocr.routes.ts (company comes from the body)
  {
    label: "ocr process",
    method: "post",
    path: () => `/api/ocr/process`,
    body: (c) => ({ content: "Receipt total 10.00", companyId: c }),
  },
];

type Actor = "member" | "firm_admin" | "platform_admin";

async function makeStranger(kind: Actor): Promise<Tenant> {
  if (kind === "firm_admin") return h.createSecondTenant({ firmRole: "firm_admin" });
  if (kind === "platform_admin") return h.createSecondTenant({ isAdmin: true });
  return h.createSecondTenant();
}

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

describe.each<Actor>(["member", "firm_admin", "platform_admin"])(
  "T-179e: %s that cannot reach the company gets the missing-company 404",
  (kind) => {
    it.each(CALLS)("$label", async (c) => {
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);

      const missingId = randomUUID();
      const missing = await stranger.as[c.method](c.path(missingId), c.body?.(missingId));
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);

      const foreign = await stranger.as[c.method](
        c.path(owner.company.id),
        c.body?.(owner.company.id)
      );
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(foreign.body.code).not.toBe("COMPANY_ACCESS_DENIED");
      expect(foreign.text).not.toContain(owner.company.id);
      if (missing.body.message === "Company not found") {
        expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      }

      // The owner (a member with the right role) is not refused as a stranger.
      const own = await owner.as[c.method](c.path(owner.company.id), c.body?.(owner.company.id));
      expect(own.body?.message, `${c.label} owner: ${own.status} ${own.text}`).not.toBe(
        "Company not found"
      );
      expect(own.body?.code).not.toBe("COMPANY_ACCESS_DENIED");
      expect(own.status).not.toBe(403);
    });
  }
);
