// Pure helpers for AI batch categorize: label the prompt items and map the model's
// reply back to them. Items are labelled 0-based, matching the example in the prompt,
// so a reply index N is the item labelled N (array position N).

/** One prompt line per item, labelled with its 0-based position. */
export function labelBatchItems(lines: string[]): string {
  return lines.map((line, i) => `${i}. ${line}`).join("\n");
}

/**
 * Pair each reply classification with the item its `index` names. Replies whose index is
 * not an integer inside [0, itemCount), or that repeat an index already used, are dropped
 * rather than assigned to a guessed item.
 */
export function mapBatchReplies<C extends { index?: unknown }, T>(
  classifications: readonly C[],
  items: readonly T[]
): Array<{ classification: C; item: T }> {
  const seen = new Set<number>();
  const out: Array<{ classification: C; item: T }> = [];
  for (const classification of classifications) {
    const idx = classification?.index;
    if (typeof idx !== "number" || !Number.isInteger(idx)) continue;
    if (idx < 0 || idx >= items.length) continue;
    if (seen.has(idx)) continue;
    seen.add(idx);
    out.push({ classification, item: items[idx] });
  }
  return out;
}
