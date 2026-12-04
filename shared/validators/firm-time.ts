/** Firm time-entry correction bodies (T-432). The entry id comes from the path, never the body. */
import { z } from "zod";

/** New hourly rate in AED. At least 0.01 (1 fil): a rate that rounds to 0 leaves the entry unbillable. */
export const firmTimeEntryRateBody = z.object({
  hourlyRate: z.number().min(0.01).max(100000),
});

/** Write-off takes no input; an empty object keeps strictBody rejecting stray fields. */
export const firmTimeEntryWriteOffBody = z.object({});
