/**
 * T-198: the body-less invoice e-invoice routes (validate, status, resubmit, submit,
 * refresh-status) must answer a foreign invoice exactly like a missing one (generic NOT_FOUND
 * "Not found"), for an unassigned NR firm_admin (a bypass actor) and for a member of another
 * company. A different code or message for the foreign invoice is an existence oracle.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { dubaiToday } from "../helpers/dates";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Actor = "member_of_other_company" | "firm_admin";

const CALLS = [
  { label: "validate", method: "get", suffix: "einvoice/validate" },
  { label: "status", method: "get", suffix: "einvoice/status" },
  { label: "resubmit", method: "post", suffix: "einvoice/resubmit" },
  { label: "submit", method: "post", suffix: "einvoice/submit" },
  { label: "refresh-status", method: "post", suffix: "einvoice/refresh-status" },
  { label: "einvoice-xml", method: "get", suffix: "einvoice-xml" },
  { label: "generate-einvoice", method: "post", suffix: "generate-einvoice" },
] as const;

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

describe.each<Actor>(["member_of_other_company", "firm_admin"])(
  "T-198 %s on body-less e-invoice routes",
  (kind) => {
    it("answers a foreign invoice exactly like a missing one", async () => {
      const owner = await h.createTenant();
      const stranger: Tenant =
        kind === "firm_admin"
          ? await h.createSecondTenant({ firmRole: "firm_admin" })
          : await h.createSecondTenant();
      const created = await owner.as.post(`/api/companies/${owner.company.id}/invoices`, {
        customerName: "Acme Gulf FZ-LLC",
        date: dubaiToday(),
        lines: [{ description: "Consulting", quantity: 1, unitPrice: 100, vatRate: 5 }],
      });
      expect(created.status, created.text).toBe(200);
      const invoiceId = created.body.id as string;

      for (const c of CALLS) {
        const path = (id: string) => `/api/invoices/${id}/${c.suffix}`;
        const call = (id: string) =>
          c.method === "get" ? stranger.as.get(path(id)) : stranger.as.post(path(id), {});
        const missing = await call(randomUUID());
        const foreign = await call(invoiceId);
        expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
        expect(missing.body.code, c.label).toBe("NOT_FOUND");
        expect(foreign.text, c.label).not.toContain(invoiceId);
        expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(missing.status);
        expect(stripRequestId(foreign.body), c.label).toEqual(stripRequestId(missing.body));
      }
    });
  }
);
