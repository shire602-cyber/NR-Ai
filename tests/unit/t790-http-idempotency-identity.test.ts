// T-790: the HTTP adapter sends a stable idempotency key on submit and, when its status body
// echoes the invoice number or uuid, refuses to prove a document that is not this invoice's.
import { describe, expect, it } from "vitest";
import { HttpEInvoiceProvider } from "../../server/services/einvoice-provider-http";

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

describe("T-790 HTTP adapter", () => {
  it("sends the document uuid as Idempotency-Key on submit", async () => {
    const { p, seen } = provider(() => ({ id: "asp-1", status: "submitted" }));
    await p.submit(submission);
    expect(seen[0].headers["Idempotency-Key"]).toBe("uuid-1");
  });

  it("the header name is configurable and can be turned off", async () => {
    const { DEFAULT_ASP_MAPPING } = await import("../../server/services/einvoice-provider-http");
    const custom = provider(() => ({ id: "asp-1", status: "submitted" }), {
      ...DEFAULT_ASP_MAPPING,
      request: { ...DEFAULT_ASP_MAPPING.request, idempotencyHeader: "X-Request-Id" },
    });
    await custom.p.submit(submission);
    expect(custom.seen[0].headers["X-Request-Id"]).toBe("uuid-1");
    const off = provider(() => ({ id: "asp-1", status: "submitted" }), {
      ...DEFAULT_ASP_MAPPING,
      request: { ...DEFAULT_ASP_MAPPING.request, idempotencyHeader: null },
    });
    await off.p.submit(submission);
    expect(off.seen[0].headers["Idempotency-Key"]).toBeUndefined();
  });

  it("verifyDocument rejects a body echoing another invoice number or uuid", async () => {
    const body = { id: "asp-1", status: "accepted", invoiceNumber: "INV-OTHER", uuid: "uuid-x" };
    const { p } = provider(() => body);
    expect(await p.verifyDocument("asp-1", { invoiceNumber: "INV-1", uuid: "uuid-1" })).toBeNull();
    expect(await p.verifyDocument("asp-1", { invoiceNumber: "INV-OTHER" })).not.toBeNull();
    expect(await p.verifyDocument("asp-1", { uuid: "uuid-1" })).toBeNull();
  });

  it("verifyDocument still proves a body that exposes no identity", async () => {
    const { p } = provider(() => ({ id: "asp-1", status: "accepted" }));
    expect(await p.verifyDocument("asp-1", { invoiceNumber: "INV-1", uuid: "uuid-1" })).not.toBe(
      null
    );
  });
});
