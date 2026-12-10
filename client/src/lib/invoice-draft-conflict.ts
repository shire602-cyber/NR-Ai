import { ApiError } from "@/lib/queryClient";

/** The latest fingerprint from a 409 DRAFT_CHANGED answer, or null for any other error. */
export function draftChangedFingerprint(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as
    | { code?: unknown; details?: { draftFingerprint?: unknown } }
    | undefined;
  if (body?.code !== "DRAFT_CHANGED") return null;
  const latest = body.details?.draftFingerprint;
  return typeof latest === "string" && latest ? latest : null;
}

export const isDraftChanged = (error: unknown): boolean => draftChangedFingerprint(error) !== null;
