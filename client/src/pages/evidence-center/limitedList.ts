import { useCallback, useState } from "react";

/** How many rows each Evidence Center list shows before the user expands it. */
export const EVIDENCE_LIST_LIMIT = { table: 20, cards: 12 } as const;

export interface LimitedList<T> {
  /** The rows to draw: the first `limit`, or all of them once expanded. */
  rows: T[];
  total: number;
  shown: number;
  /** True when more rows exist than the limit, so the footer is needed. */
  truncated: boolean;
  expanded: boolean;
}

/** Pure slicing rule shared by every list: never hide rows without saying how many exist. */
export function limitList<T>(
  items: readonly T[],
  limit: number,
  expanded: boolean
): LimitedList<T> {
  const truncated = items.length > limit;
  const rows = expanded || !truncated ? [...items] : items.slice(0, limit);
  return { rows, total: items.length, shown: rows.length, truncated, expanded };
}

/** Which lists the user has expanded, keyed by list name. */
export function useExpandedLists() {
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(new Set());
  const isExpanded = useCallback((key: string) => expandedKeys.has(key), [expandedKeys]);
  const toggle = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  return { isExpanded, toggle };
}
