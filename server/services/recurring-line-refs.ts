// T-1080: a recurring template keeps product, cost-centre and income-account ids that can go
// stale (deleted later). Generation must say so on the template instead of failing silently, and
// editing a template must not be blocked by an id it already held.
import { sql } from "drizzle-orm";

type RefLine = {
  productId?: string | null;
  costCenterId?: string | null;
  revenueAccountId?: string | null;
};
type Executor = { execute: (q: ReturnType<typeof sql>) => Promise<unknown> };

const TABLES = {
  product: "products",
  costCentre: "cost_centers",
  incomeAccount: "accounts",
} as const;

export type MissingRefKind = keyof typeof TABLES;

async function exists(q: Executor, table: string, companyId: string, id: string) {
  const r = (await q.execute(
    sql`SELECT 1 FROM ${sql.raw(table)} WHERE id = ${id} AND company_id = ${companyId}`
  )) as { rows?: unknown[] } | unknown[];
  return (Array.isArray(r) ? r : (r.rows ?? [])).length > 0;
}

/**
 * Which referenced rows no longer exist for the company. An archived or inactive income account
 * still exists, so it is not reported (posting falls back to the item rule, as before).
 */
export async function missingLineRefs(
  q: Executor,
  companyId: string,
  lines: RefLine[]
): Promise<MissingRefKind[]> {
  const wanted: Array<[MissingRefKind, Set<string>]> = [
    ["product", new Set(lines.map((l) => l.productId).filter(Boolean) as string[])],
    ["costCentre", new Set(lines.map((l) => l.costCenterId).filter(Boolean) as string[])],
    ["incomeAccount", new Set(lines.map((l) => l.revenueAccountId).filter(Boolean) as string[])],
  ];
  const missing: MissingRefKind[] = [];
  for (const [kind, ids] of wanted) {
    for (const id of ids) {
      if (!(await exists(q, TABLES[kind], companyId, id))) {
        missing.push(kind);
        break;
      }
    }
  }
  return missing;
}

const KIND_TEXT: Record<MissingRefKind, string> = {
  product: "a product",
  costCentre: "a cost centre",
  incomeAccount: "an income account",
};

export function missingRefsMessage(kinds: MissingRefKind[]): string {
  return `A template line refers to ${kinds.map((k) => KIND_TEXT[k]).join(", ")} that no longer exists; edit the template and clear it, then it will bill again`;
}

/** The lines with every id the stored template already held removed: only new ids need checking. */
export function newRefsOnly<T extends RefLine>(lines: T[], storedLinesJson: string): T[] {
  let stored: RefLine[] = [];
  try {
    const parsed = JSON.parse(storedLinesJson);
    if (Array.isArray(parsed)) stored = parsed;
  } catch {
    // unreadable stored lines: check every id
  }
  const had = (key: keyof RefLine) =>
    new Set(stored.map((l) => l?.[key]).filter(Boolean) as string[]);
  const [p, c, a] = [had("productId"), had("costCenterId"), had("revenueAccountId")];
  return lines.map((l) => ({
    ...l,
    productId: l.productId && p.has(l.productId) ? null : l.productId,
    costCenterId: l.costCenterId && c.has(l.costCenterId) ? null : l.costCenterId,
    revenueAccountId: l.revenueAccountId && a.has(l.revenueAccountId) ? null : l.revenueAccountId,
  }));
}
