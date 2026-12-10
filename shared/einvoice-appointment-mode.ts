/**
 * T-1088: the EmaraTax appointment steps are a real action with the tax authority. They are shown
 * only for a production connection. A sandbox connection, and a connection whose environment is not
 * known, get no instruction to appoint a provider in EmaraTax. Shared by the client and the server
 * (the approver-request e-mail is sent only for production).
 */
export type AppointmentMode = "production" | "sandbox" | "unknown";

export function appointmentMode(environment: string | null | undefined): AppointmentMode {
  if (environment === "production") return "production";
  if (environment === "sandbox") return "sandbox";
  return "unknown";
}

/**
 * Copy keys that tell the user to act in EmaraTax. Outside production they resolve to a
 * `<key>_neutral` sibling that points to Settings instead. Production keeps the original key.
 */
export const EMARATAX_ACTION_COPY_KEYS: ReadonlySet<string> = new Set([
  "einvoicing.block_legal_entity_not_active",
  "einvoicing.block_legal_entity_delinked",
  "einvoicing.err_EINVOICE_LEGAL_ENTITY_NOT_ACTIVE",
  "einvoicing.err_EINVOICE_LEGAL_ENTITY_DELINKED",
]);

/**
 * `environment` is the document's own pinned environment; `fallback` is its provider's
 * environment, used only when nothing is pinned, so a production document keeps the original copy.
 */
export function appointmentCopyKey(
  key: string,
  environment: string | null | undefined,
  fallback?: string | null
): string {
  const resolved = environment ?? fallback;
  return appointmentMode(resolved) !== "production" && EMARATAX_ACTION_COPY_KEYS.has(key)
    ? `${key}_neutral`
    : key;
}
