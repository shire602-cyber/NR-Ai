/**
 * The accredited e-invoicing providers this build knows (E2).
 *
 * One line per provider. To drop a provider after the commercial decision, delete its line here,
 * its files, and the touch points outside them (route registration, webhook prefix, CSRF
 * exemption, error codes, settings card, locale keys) that docs/einvoicing-providers.md lists;
 * tests/unit/einvoice-provider-discard.test.ts keeps that list complete.
 *
 * Company selection and credentials are resolved by company-provider.ts. The environment-only
 * helpers remain available for the standalone adapter and its legacy integration contracts.
 */
import type { EInvoiceProviderModule, ProviderEnvironment } from "./types";
import { MOF_ASP_REGISTER_URL } from "./types";
import { ACUBE_PROVIDER_MODULE } from "./acube";

const MODULES: readonly EInvoiceProviderModule[] = [ACUBE_PROVIDER_MODULE];

/** Every provider compiled into this build (configured or not). */
export function registeredProviderIds(): string[] {
  return MODULES.map((m) => m.id);
}

/** A registered provider by its EINVOICE_PROVIDER id, configured or not. */
export function providerModule(id: string | null | undefined): EInvoiceProviderModule | null {
  const key = String(id ?? "")
    .trim()
    .toLowerCase();
  return MODULES.find((m) => m.id === key) ?? null;
}

/**
 * An EINVOICE_PROVIDER value that names no available provider (for example a provider that was
 * removed from the build). Boot logs it; nothing crashes and e-invoicing stays not connected.
 */
export function unavailableProviderSetting(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = String(env.EINVOICE_PROVIDER ?? "")
    .trim()
    .toLowerCase();
  return value && value !== "mock" && value !== "http" && !providerModule(value) ? value : null;
}

/** The provider EINVOICE_PROVIDER selects, when it names a registered one. */
export function selectedProviderModule(
  env: NodeJS.ProcessEnv = process.env
): EInvoiceProviderModule | null {
  return providerModule(env.EINVOICE_PROVIDER);
}

/**
 * The providers a caller may use: only the selected one, and only once its credentials are set.
 * Zero or one entry; never a provider that is merely compiled in.
 */
export function configuredProviderModules(
  env: NodeJS.ProcessEnv = process.env
): EInvoiceProviderModule[] {
  const m = selectedProviderModule(env);
  return m && m.configured(env) ? [m] : [];
}

export function activeProviderModule(
  env: NodeJS.ProcessEnv = process.env
): EInvoiceProviderModule | null {
  return configuredProviderModules(env)[0] ?? null;
}

/** Is this provider the selected, configured one (for its own routes and jobs)? */
export function providerIsActive(id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return activeProviderModule(env)?.id === id;
}

export interface PublicProviderInfo {
  id: string;
  displayName: string;
  legalName: string;
  accreditationNumber: string;
  registerUrl: string;
  website: string;
  emaraTaxListing: string;
  environment: ProviderEnvironment;
}

/** What the UI may show about the active provider (no secrets, no env values). */
export function publicProviderInfo(
  env: NodeJS.ProcessEnv = process.env
): PublicProviderInfo | null {
  const m = activeProviderModule(env);
  return m ? providerInfo(m, env) : null;
}

export function providerInfo(
  m: EInvoiceProviderModule,
  env: NodeJS.ProcessEnv
): PublicProviderInfo {
  return {
    id: m.id,
    displayName: m.displayName,
    legalName: m.legalName,
    accreditationNumber: m.accreditationNumber,
    registerUrl: MOF_ASP_REGISTER_URL,
    website: m.website,
    emaraTaxListing: m.emaraTaxListing,
    environment: m.environment(env),
  };
}
