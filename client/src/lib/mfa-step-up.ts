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
