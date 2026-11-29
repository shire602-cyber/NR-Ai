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
    /**
     * Required for the first lifecycle step of a company that already sends live e-invoices and
     * has no lifecycle row: the step gates production dispatch until production_enabled.
     */
    confirmProductionGate: z.boolean().optional(),
  })
  .strict();
export type LifecycleTransitionBody = z.infer<typeof lifecycleTransitionBody>;
