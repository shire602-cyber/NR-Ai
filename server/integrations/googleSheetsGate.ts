import type { NextFunction, Request, Response } from "express";
import { DomainError } from "../errors";
import { isCapabilityLive } from "../../shared/capabilities";
import { isFeatureDisabled } from "../config/pilot-exclusions";

/**
 * The Google Sheets connector authenticates with ONE platform credential (service account or a
 * single OAuth refresh token from env), not a per-tenant grant. Every tenant therefore reaches
 * every spreadsheet that identity can see. Until per-tenant OAuth exists the integration stays
 * off unless the operator explicitly acknowledges that risk (T-338).
 */
export function isGoogleSheetsSharedCredentialEnabled(): boolean {
  return process.env.GOOGLE_SHEETS_SHARED_CREDENTIAL_ACK === "true";
}

/**
 * The ONE predicate for "Google Sheets can be used": the connector is configured (capability
 * live) AND the operator acknowledged the shared-credential risk. Every availability decision
 * (routes, delivery channel labels, settings validation, executor) goes through it.
 */
export function googleSheetsDeliveryAvailable(): boolean {
  // T-pilot: a deployment that excludes third-party connectors never reaches Google.
  if (isFeatureDisabled("thirdPartyConnectors")) return false;
  return isGoogleSheetsSharedCredentialEnabled() && isCapabilityLive("google_sheets");
}

export function googleSheetsDisabledError(): DomainError {
  return new DomainError(
    "GOOGLE_SHEETS_DISABLED",
    503,
    undefined,
    "Google Sheets integration is not available"
  );
}

/** Mounted in front of every /api/integrations/google-sheets route. */
export function requireGoogleSheetsEnabled(_req: Request, _res: Response, next: NextFunction) {
  if (!isGoogleSheetsSharedCredentialEnabled()) return next(googleSheetsDisabledError());
  next();
}
