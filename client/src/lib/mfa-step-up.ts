/**
 * T-250: shared MFA step-up prompt.
 *
 * A sensitive route answers 403 MFA_STEP_UP_REQUIRED when the session has no recent second-factor
 * check. apiRequest hands such a refusal to `askStepUp`; the mounted MfaStepUpDialog collects a
 * code, POSTs it to /api/auth/mfa/step-up and resolves true, and the request is replayed once.
 * Concurrent refusals share one prompt and one promise. Without a mounted dialog, or when the user
 * cancels, the original refusal is shown.
 */

type Prompter = () => Promise<boolean>;

let prompter: Prompter | null = null;
let inFlight: Promise<boolean> | null = null;

/** The dialog registers itself here; returns an unregister function. */
export function registerStepUpPrompter(p: Prompter): () => void {
  prompter = p;
  return () => {
    if (prompter === p) prompter = null;
  };
}

/** True when the error body is the step-up refusal. */
export function isStepUpBody(body: Record<string, unknown> | undefined): boolean {
  return body?.code === "MFA_STEP_UP_REQUIRED";
}

/**
 * For raw `fetch` callers (blob downloads that cannot go through apiRequest): on a 403
 * MFA_STEP_UP_REQUIRED, ask for a code and retry once. Resolves null when the person cancels so the
 * caller stops quietly; with no prompter registered it returns the original 403; any other response is returned as is.
 */
export async function fetchWithStepUp(send: () => Promise<Response>): Promise<Response | null> {
  const first = await send();
  if (first.status !== 403) return first;
  const body = (await first
    .clone()
    .json()
    .catch(() => undefined)) as Record<string, unknown> | undefined;
  if (!isStepUpBody(body)) return first;
  if (!prompter) return first; // nobody can ask: the caller sees the original 403
  if (!(await askStepUp())) return null;
  return send();
}

/** Ask for a code; true once the server accepted it, false when nobody can ask or it was cancelled. */
export function askStepUp(): Promise<boolean> {
  if (!prompter) return Promise.resolve(false);
  if (!inFlight) {
    const run = prompter;
    inFlight = run()
      .catch(() => false)
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}
