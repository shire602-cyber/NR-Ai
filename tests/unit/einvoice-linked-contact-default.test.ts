/**
 * T-717: a linked contact with the default or blank country is treated as AE by loadEInvoiceBuyer
 * (existing convention), so with no TRN it gets the 9900000098 placeholder, and the buyer
 * identifier gate (ibr-135-ae) still applies.
 */
import { expect, it, vi } from "vitest";
import type { Company, Invoice } from "../../shared/schema";

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/einvoice/store", () => ({
  getBuyerEndpoint: async () => null,
}));

import { loadEInvoiceBuyer } from "../../server/services/einvoice/context";
import {
  buyerEndpointDefault,
  validateForEInvoicing,
} from "../../server/services/einvoice.service";
import { PINT_AE_FIXTURES, fixtureCompany } from "../fixtures/pint-ae/fixtures";

const standard = PINT_AE_FIXTURES.find((f) => f.name === "standard")!;

const connFor = (country: string | null) =>
  ({
    select: () => ({
      from: () => ({
        where: async () => [
          {
            id: "contact-1",
            name: "Walk-up LLC",
            country,
            city: "Dubai",
            emirate: "dubai",
            addressStreet: "Street 1",
            trnNumber: null,
          },
        ],
      }),
    }),
  }) as never;

it.each(["UAE", "", null])(
  "treats a linked contact with country %j as domestic",
  async (country) => {
    const invoice = {
      ...standard.invoice,
      customerTrn: null,
      contactId: "contact-1",
      einvoiceBuyerContactId: null,
    } as unknown as Invoice;
    const customer = await loadEInvoiceBuyer(invoice, fixtureCompany as Company, connFor(country));
    expect(customer.country).toBe("AE");
    expect(buyerEndpointDefault(invoice, standard.lines, { customer })?.kind).toBe("domestic");
    // No legal id on the contact: the ibr-135-ae gate still applies.
    const codes = validateForEInvoicing(invoice, standard.lines, fixtureCompany, { customer }).map(
      (i) => i.code
    );
    expect(codes).toEqual(["EINVOICE_BUYER_IDENTIFIER_REQUIRED"]);
  }
);
