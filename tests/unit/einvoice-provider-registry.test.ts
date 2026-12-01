/**
 * E2: the provider registry only exposes the provider EINVOICE_PROVIDER selects, and only once its
 * credentials are configured; another provider's credentials are never picked up.
 */
import { describe, expect, it } from "vitest";
import {
  activeProviderModule,
  configuredProviderModules,
  providerModule,
  publicProviderInfo,
  registeredProviderIds,
  selectedProviderModule,
  unavailableProviderSetting,
} from "../../server/services/einvoice/providers/registry";
import { companyProviderHealth } from "../../server/services/einvoice/providers/company-provider";
import {
  EInvoiceProviderError,
  getEInvoiceProvider,
} from "../../server/services/einvoice-provider";

const ACUBE = { ACUBE_EMAIL: "a@example.test", ACUBE_PASSWORD: "pw" };
const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;

describe("E2 provider registry", () => {
  it("knows the one accredited provider, with its MoF accreditation number", () => {
    expect(registeredProviderIds()).toEqual(["acube"]);
    expect(providerModule("acube")?.accreditationNumber).toBe("188961");
  });

  it("exposes nothing when no provider is selected, even with credentials present", () => {
    expect(configuredProviderModules(env({ ...ACUBE }))).toEqual([]);
    expect(publicProviderInfo(env({ ...ACUBE }))).toBeNull();
  });

  it("exposes nothing when the selected provider lacks its credentials", () => {
    expect(configuredProviderModules(env({ EINVOICE_PROVIDER: "acube" }))).toEqual([]);
  });

  it("exposes exactly the selected, configured provider", () => {
    expect(
      configuredProviderModules(env({ EINVOICE_PROVIDER: "Acube", ...ACUBE })).map((m) => m.id)
    ).toEqual(["acube"]);
    expect(activeProviderModule(env({ EINVOICE_PROVIDER: "acube", ...ACUBE }))?.id).toBe("acube");
    expect(
      publicProviderInfo(env({ EINVOICE_PROVIDER: "acube", ...ACUBE, ACUBE_ENV: "production" }))
    ).toEqual({
      id: "acube",
      displayName: "A-Cube",
      legalName: "Platform ACube Technologies LLC",
      accreditationNumber: "188961",
      registerUrl: expect.stringMatching(/^https:\/\/mof\.gov\.ae\//),
      website: "https://www.acubeapi.com/en/uae",
      emaraTaxListing: expect.any(String),
      environment: "production",
    });
  });

  it("public info never carries a credential", () => {
    const info = JSON.stringify(publicProviderInfo(env({ EINVOICE_PROVIDER: "acube", ...ACUBE })));
    expect(info).not.toContain("pw");
    expect(info).not.toContain("a@example.test");
  });

  it("getEInvoiceProvider refuses a selected provider without credentials (503), names registered ids for typos", () => {
    expect(() => getEInvoiceProvider(env({ EINVOICE_PROVIDER: "acube" }))).toThrow(
      EInvoiceProviderError
    );
    expect(() => getEInvoiceProvider(env({ EINVOICE_PROVIDER: "acme" }))).toThrow(/"acube"/);
    expect(getEInvoiceProvider(env({ EINVOICE_PROVIDER: "acube", ...ACUBE })).name).toBe("acube");
  });

  it("treats a removed provider setting as not connected instead of crashing", async () => {
    // Complyance was removed; a deployment may still carry EINVOICE_PROVIDER=complyance.
    const removed = env({ EINVOICE_PROVIDER: "complyance", COMPLYANCE_API_KEY: "key", ...ACUBE });
    expect(providerModule("complyance")).toBeNull();
    expect(selectedProviderModule(removed)).toBeNull();
    expect(activeProviderModule(removed)).toBeNull();
    expect(configuredProviderModules(removed)).toEqual([]);
    expect(unavailableProviderSetting(removed)).toBe("complyance");
    expect(unavailableProviderSetting(env({ EINVOICE_PROVIDER: "acube" }))).toBeNull();
    expect(unavailableProviderSetting(env({}))).toBeNull();
    expect(() => getEInvoiceProvider(removed)).toThrow(EInvoiceProviderError);
    try {
      getEInvoiceProvider(removed);
    } catch (error) {
      expect(error).toMatchObject({ code: "EINVOICE_PROVIDER_NOT_CONFIGURED" });
    }
    // A company that chose the removed partner is reported as not connected, without throwing.
    await expect(
      companyProviderHealth({ id: "company-1", einvoicePartner: "complyance" }, removed)
    ).resolves.toEqual({
      chosenProvider: null,
      status: "not_selected",
      environment: null,
      provider: null,
    });
  });
});
