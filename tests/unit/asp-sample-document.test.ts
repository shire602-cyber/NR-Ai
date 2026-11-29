import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSampleDocument } from "../../scripts/ops/asp-sample-document";

// Seller TRN 1 + 9 digits + "000" + "03": distinct TIN prefix from the fixture.
const SELLER_TRN = "165131515900003";

function sellerEndpoint(xml: string): string | null {
  const m = xml.match(
    /<cac:AccountingSupplierParty>[\s\S]*?<cbc:EndpointID[^>]*>([^<]*)<\/cbc:EndpointID>/
  );
  return m ? m[1] : null;
}

vi.setConfig({ testTimeout: 60_000 });

describe("buildSampleDocument seller TIN", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses ASP_DRYRUN_SELLER_TIN as the seller EndpointID", async () => {
    vi.stubEnv("ASP_DRYRUN_SELLER_TRN", SELLER_TRN);
    vi.stubEnv("ASP_DRYRUN_SELLER_TIN", "1651315159");
    const doc = await buildSampleDocument();
    expect(sellerEndpoint(doc.xml)).toBe("1651315159");
  });

  it("prefers the sellerTin option over the environment", async () => {
    vi.stubEnv("ASP_DRYRUN_SELLER_TIN", "1651315159");
    const doc = await buildSampleDocument({ sellerTin: "1777777777" });
    expect(sellerEndpoint(doc.xml)).toBe("1777777777");
  });

  it("falls back to the TIN derived from the seller TRN", async () => {
    vi.stubEnv("ASP_DRYRUN_SELLER_TIN", "");
    vi.stubEnv("ASP_DRYRUN_SELLER_TRN", SELLER_TRN);
    const doc = await buildSampleDocument();
    expect(sellerEndpoint(doc.xml)).toBe(SELLER_TRN.slice(0, 10));
  });

  it("keeps the fixture TIN by default", async () => {
    vi.stubEnv("ASP_DRYRUN_SELLER_TIN", "");
    vi.stubEnv("ASP_DRYRUN_SELLER_TRN", "");
    const doc = await buildSampleDocument();
    expect(sellerEndpoint(doc.xml)).toBe("1001234567");
  });

  it("rejects an invalid TIN, naming ASP_DRYRUN_SELLER_TIN", async () => {
    vi.stubEnv("ASP_DRYRUN_SELLER_TIN", "12345");
    await expect(buildSampleDocument()).rejects.toThrow(/ASP_DRYRUN_SELLER_TIN/);
  });
});
