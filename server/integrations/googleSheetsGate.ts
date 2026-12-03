import type { NextFunction, Request, Response } from "express";
import { DomainError } from "../errors";

/**
 * The Google Sheets connector authenticates with ONE platform credential (service account or a
 * single OAuth refresh token from env), not a per-tenant grant. Every tenant therefore reaches
 * every spreadsheet that identity can see. Until per-tenant OAuth exists the integration stays
 * off unless the operator explicitly acknowledges that risk (T-338).
 */
export function isGoogleSheetsSharedCredentialEnabled(): boolean {
  return process.env.GOOGLE_SHEETS_SHARED_CREDENTIAL_ACK === "true";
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
