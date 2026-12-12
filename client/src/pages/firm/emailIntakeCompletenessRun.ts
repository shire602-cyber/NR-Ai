/**
 * A completeness check result together with the exact inputs it was computed for. The chase
 * action must use these captured inputs, never the live form values, so a result for client A can
 * only ever raise chases for client A and the same period.
 */
export interface CompletenessRun<R> {
  companyId: string;
  periodStart: string;
  periodEnd: string;
  data: R;
}

export interface CompletenessInputs {
  companyId: string;
  periodStart: string;
  periodEnd: string;
}

export function sameCompletenessInputs(a: CompletenessInputs, b: CompletenessInputs): boolean {
  return (
    a.companyId === b.companyId && a.periodStart === b.periodStart && a.periodEnd === b.periodEnd
  );
}

export function completenessRunPath(inputs: CompletenessInputs): string {
  const { companyId, periodStart, periodEnd } = inputs;
  return `/api/firm/email-intake/completeness/${encodeURIComponent(companyId)}?periodStart=${encodeURIComponent(periodStart)}&periodEnd=${encodeURIComponent(periodEnd)}`;
}

export function buildChaseRequest(run: CompletenessInputs): {
  path: string;
  body: { periodStart: string; periodEnd: string };
} {
  return {
    path: `/api/firm/email-intake/completeness/${encodeURIComponent(run.companyId)}/chase`,
    body: { periodStart: run.periodStart, periodEnd: run.periodEnd },
  };
}
