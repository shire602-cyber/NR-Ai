import { z } from "zod";

/** The lifecycle states of a company's e-invoicing legal entity (shared with the client). */
export const LIFECYCLE_STATE_VALUES = [
  "onboarding_requested",
  "identity_checked",
  "partner_linked",
  "sandbox_verified",
  "production_enabled",
  "suspended",
] as const;

export const lifecycleTransitionBody = z
  .object({
    to: z.enum(LIFECYCLE_STATE_VALUES),
    reason: z.string().trim().min(3).max(500),
    /** Administrator attestation of sandbox verification (no sandbox evidence on this database). */
    attestSandbox: z.boolean().optional(),
  })
  .strict();
export type LifecycleTransitionBody = z.infer<typeof lifecycleTransitionBody>;
