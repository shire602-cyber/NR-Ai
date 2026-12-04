/** Firm time-entry correction bodies (T-432). The entry id comes from the path, never the body. */
import { z } from "zod";

/** New hourly rate in AED. Must be positive: a rate of 0 would leave the entry unbillable. */
export const firmTimeEntryRateBody = z.object({
  hourlyRate: z.number().positive().max(100000),
});

/** Write-off takes no input; an empty object keeps strictBody rejecting stray fields. */
export const firmTimeEntryWriteOffBody = z.object({});
