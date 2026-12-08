/**
 * "Ready to file" in the VAT queue counts only returns that are ready and not yet submitted.
 * Submitted and filed returns are already past that step, so they are excluded.
 */
export const VAT_READY_TO_FILE_STATUSES: readonly string[] = ["ready"];

export function countReadyToFile(queue: ReadonlyArray<{ status: string }>): number {
  return queue.filter((e) => VAT_READY_TO_FILE_STATUSES.includes(e.status)).length;
}
