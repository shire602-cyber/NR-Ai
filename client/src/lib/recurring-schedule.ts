/**
 * The edit form must not rewind a running schedule: the PATCH carries `nextRunDate` only when the
 * user moved the start date of a template that has not generated anything yet. Otherwise the
 * server keeps its own next run date (a template that issued 10 invoices keeps its place).
 */
export function editNextRunDate(opts: {
  totalGenerated: number | null | undefined;
  previousStartDate: string;
  newStartDate: string;
}): { nextRunDate: string } | Record<string, never> {
  const untouched = !opts.totalGenerated;
  const moved = opts.previousStartDate.slice(0, 10) !== opts.newStartDate;
  return untouched && moved ? { nextRunDate: opts.newStartDate } : {};
}
