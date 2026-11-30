// Pure pass/fail decision for scripts/perf-budget.mjs. Short endpoints are noisy on
// shared CI runners, so an endpoint over budget is re-measured once and only fails
// if the re-measure is also over budget. Endpoints under budget the first time are
// never re-measured.

/**
 * @param {object} opts
 * @param {string[]} opts.endpoints
 * @param {(ep: string) => Promise<number>} opts.measure  returns p95 in ms
 * @param {(ep: string) => number} opts.budgetFor
 * @param {boolean} [opts.remeasure] false for --update (no second pass)
 * @returns {Promise<{ results: Record<string, number>, rows: Array<{ ep: string, budget: number, first: number, second: number | null, ok: boolean }>, failed: string[] }>}
 */
export async function measureWithRemeasure({ endpoints, measure, budgetFor, remeasure = true }) {
  const rows = [];
  for (const ep of endpoints) {
    const budget = budgetFor(ep);
    const first = await measure(ep);
    rows.push({ ep, budget, first, second: null, ok: first <= budget });
  }
  for (const row of rows) {
    if (row.ok || !remeasure) continue;
    row.second = await measure(row.ep);
    row.ok = row.second <= row.budget;
  }
  const results = {};
  for (const row of rows) results[row.ep] = row.second ?? row.first;
  return { results, rows, failed: rows.filter((r) => !r.ok).map((r) => r.ep) };
}
