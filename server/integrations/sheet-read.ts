import { createLogger } from "../config/logger";

const log = createLogger("google-sheets");

interface ProviderErrorShape {
  code?: unknown;
  status?: unknown;
  errors?: unknown;
  response?: { status?: unknown; data?: { error?: { status?: unknown; errors?: unknown } } };
}

/** The 403/404 status Google answered with, or null when the error is anything else. */
export function sheetUnreachableStatus(err: unknown): 403 | 404 | null {
  const e = (err ?? {}) as ProviderErrorShape;
  for (const v of [e.code, e.status, e.response?.status]) {
    if (v === 403 || v === "403") return 403;
    if (v === 404 || v === "404") return 404;
  }
  return null;
}

/**
 * Google's machine reason (for example `forbidden`, `notFound`, `rateLimitExceeded`). Only the
 * short reason code is returned: never the provider message, which can echo request detail.
 */
function providerReason(err: unknown): string | null {
  const e = (err ?? {}) as ProviderErrorShape;
  const lists = [e.errors, e.response?.data?.error?.errors];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    const reason = (list[0] as { reason?: unknown } | undefined)?.reason;
    if (typeof reason === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(reason)) return reason;
  }
  const status = e.response?.data?.error?.status;
  return typeof status === "string" && /^[A-Z_]{1,64}$/.test(status) ? status : null;
}

/**
 * T-397: Google answers 403/404 for a sheet the platform account cannot see. Return null so the
 * caller reports the same not-found as a foreign sheet instead of a 500 with the provider message.
 * T-428: the real provider status is logged first, so a revoked credential (403) can be told
 * apart from a wrong sheet id (404). The log carries no token, message or cell data.
 */
export async function readSheet<T>(
  read: () => Promise<T>,
  context: { operation: string; spreadsheetId: string }
): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    const status = sheetUnreachableStatus(err);
    if (status === null) throw err;
    log.warn(
      {
        providerStatus: status,
        operation: context.operation,
        spreadsheetId: context.spreadsheetId,
        reason: providerReason(err),
      },
      "Google Sheets read refused by provider; reported as not found"
    );
    return null;
  }
}
