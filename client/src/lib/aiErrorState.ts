/**
 * Which state an AI call's failure puts the screen in. Keyed on the server's error code, never on
 * the HTTP status: a bare 503 (gateway, deploy, outage) must not read as "AI is switched off".
 */
export type AiErrorState = "off" | "limit" | "unavailable";

export function aiErrorState(error: unknown): AiErrorState {
  const body = (error as { body?: { code?: unknown } } | null | undefined)?.body;
  const code = body && typeof body === "object" ? body.code : undefined;
  if (code === "AI_NOT_CONFIGURED") return "off";
  if (code === "AI_QUOTA_EXCEEDED") return "limit";
  return "unavailable";
}
