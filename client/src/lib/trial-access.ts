import { createContext } from "react";

export const TrialReadOnlyContext = createContext(false);

/**
 * Set by ProtectedLayout around page content when the shell owns trial-status placement
 * (one-line sidebar footer pill above TRIAL_WARN_DAYS; single status slot at TRIAL_WARN_DAYS or
 * less). Page-level <TrialBanner /> mounts defer to the shell so the banner never duplicates.
 */
export const TrialStatusManagedContext = createContext(false);
