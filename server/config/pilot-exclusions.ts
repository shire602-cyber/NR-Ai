import { parseDisabledFeatures } from "../../shared/pilot-exclusions";
import { createLogger } from "./logger";

const log = createLogger("pilot-exclusions");

/**
 * T-320: the features a deployment keeps out of reach (env DISABLED_FEATURES, validated at boot
 * in config/env.ts). Read from process.env on each call (memoised on the raw string) so tests can
 * set it per file; production sets it once.
 */
let cachedRaw: string | undefined;
let cachedIds: readonly string[] = [];

export function disabledFeatureIds(): readonly string[] {
  const raw = process.env.DISABLED_FEATURES;
  if (raw === cachedRaw) return cachedIds;
  cachedRaw = raw;
  try {
    cachedIds = parseDisabledFeatures(raw);
  } catch (error) {
    // Boot validation already refused an invalid value (env.ts), so this means the variable
    // changed after boot. Fail loudly in the log (once per value), never throw from a request.
    log.error({ error, raw }, "DISABLED_FEATURES is invalid: no feature is excluded");
    cachedIds = [];
  }
  return cachedIds;
}

export function isFeatureDisabled(id: string): boolean {
  return disabledFeatureIds().includes(id);
}

/** Background job name -> the feature that owns it. */
export const JOB_FEATURES: Readonly<Record<string, string>> = {
  "gl.autonomousClassificationScan": "aiAssistant",
  "gl.releaseStaleClaims": "aiAssistant",
  "anomalies.scan": "aiAssistant",
  "payroll.expiryAlerts": "payroll",
  "einvoice.retry": "einvoiceTransmission",
  "einvoice.backlogAlert": "einvoiceTransmission",
  "einvoice.providerEvents": "einvoiceTransmission",
  "einvoice.acubePoll": "einvoiceTransmission",
  "budgets.varianceScan": "budgets",
  "webhooks.deliveryRetry": "outboundWebhooks",
};

/** True when the job belongs to a disabled feature (registerJob then skips it). */
export function jobDisabledByPilot(name: string): boolean {
  const feature = JOB_FEATURES[name];
  return feature !== undefined && isFeatureDisabled(feature);
}
