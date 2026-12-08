// T-790: the HTTP adapter sends an idempotency key bound to the frozen bytes on submit and, when
// the mapping opts in to identity paths and the status body echoes the invoice number or uuid,
// refuses to prove a document that is not this invoice's.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ASP_MAPPING,
  HttpEInvoiceProvider,
  loadAspMapping,
} from "../../server/services/einvoice-provider-http";

function provider(respond: (url: string, init: RequestInit) => unknown, mapping?: object) {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const p = new HttpEInvoiceProvider(
    { EINVOICE_ASP_BASE_URL: "https://asp.example.ae/v1", EINVOICE_ASP_API_KEY: "k" } as never,
    {
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({ url: String(url), headers: init.headers as Record<string, string> });
        return new Response(JSON.stringify(respond(String(url), init)), { status: 200 });
      }) as unknown as typeof fetch,
      mapping: mapping as never,
    }
  );
  return { p, seen };
}

const submission = {
  invoiceId: "i1",
  companyId: "c1",
  invoiceNumber: "INV-1",
  uuid: "uuid-1",
  xml: "<Invoice/>",
} as never;

const keyFor = (xml: string) => `uuid-1:${createHash("sha256").update(xml).digest("hex")}`;

describe("T-790 HTTP adapter", () => {
  it("sends <uuid>:<sha256(xml)> as Idempotency-Key; new bytes under the same uuid change it", async () => {
    const { p, seen } = provider(() => ({ id: "asp-1", status: "submitted" }));
    await p.submit(submission);
    await p.submit(submission);
    await p.submit({ ...(submission as object), xml: "<Invoice>fixed</Invoice>" } as never);
    expect(seen[0].headers["Idempotency-Key"]).toBe(keyFor("<Invoice/>"));
    expect(seen[1].headers["Idempotency-Key"]).toBe(seen[0].headers["Idempotency-Key"]);
    expect(seen[2].headers["Idempotency-Key"]).toBe(keyFor("<Invoice>fixed</Invoice>"));
    expect(seen[2].headers["Idempotency-Key"]).not.toBe(seen[0].headers["Idempotency-Key"]);
  });

  it("the header name is configurable and can be turned off", async () => {
    const custom = provider(() => ({ id: "asp-1", status: "submitted" }), {
      ...DEFAULT_ASP_MAPPING,
      request: { ...DEFAULT_ASP_MAPPING.request, idempotencyHeader: "X-Request-Id" },
    });
    await custom.p.submit(submission);
    expect(custom.seen[0].headers["X-Request-Id"]).toBe(keyFor("<Invoice/>"));
    const off = provider(() => ({ id: "asp-1", status: "submitted" }), {
      ...DEFAULT_ASP_MAPPING,
      request: { ...DEFAULT_ASP_MAPPING.request, idempotencyHeader: null },
    });
    await off.p.submit(submission);
    expect(off.seen[0].headers["Idempotency-Key"]).toBeUndefined();
  });

  it("verifyDocument rejects a body echoing another identity when the mapping opts in", async () => {
    const mapping = {
      ...DEFAULT_ASP_MAPPING,
      response: {
        ...DEFAULT_ASP_MAPPING.response,
        invoiceNumber: ["invoiceNumber"],
        uuid: ["uuid"],
      },
    };
    const body = { id: "asp-1", status: "accepted", invoiceNumber: "INV-OTHER", uuid: "uuid-x" };
    const { p } = provider(() => body, mapping);
    expect(await p.verifyDocument("asp-1", { invoiceNumber: "INV-1", uuid: "uuid-1" })).toBeNull();
    expect(await p.verifyDocument("asp-1", { invoiceNumber: "INV-OTHER" })).not.toBeNull();
    expect(await p.verifyDocument("asp-1", { uuid: "uuid-1" })).toBeNull();
  });

  it("identity paths have no default: a custom mapping without them still verifies", async () => {
    expect(DEFAULT_ASP_MAPPING.response.invoiceNumber).toBeUndefined();
    expect(DEFAULT_ASP_MAPPING.response.uuid).toBeUndefined();
    expect(loadAspMapping({} as never).response.uuid).toBeUndefined();
    const body = { id: "asp-1", status: "accepted", number: "INV-OTHER", uuid: "uuid-x" };
    const { p } = provider(() => body);
    expect(
      await p.verifyDocument("asp-1", { invoiceNumber: "INV-1", uuid: "uuid-1" })
    ).not.toBeNull();
  });
});
