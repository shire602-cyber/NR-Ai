import { formatDate } from "@/lib/format-date";

/**
 * Fill `[company]`, `[date]` and (when given) `[period]` in a message template. Any other
 * `[token]`, and `[period]` without a value, is left as the user's editable placeholder.
 */
export function fillTemplatePlaceholders(
  text: string,
  values: { company?: string | null; date?: string | Date | null; period?: string | null },
  locale: string = "en"
): string {
  const map: Record<string, string> = {};
  if (values.company) map.company = values.company;
  if (values.date) map.date = formatDate(values.date, locale);
  if (values.period) map.period = values.period;
  return text.replace(/\[(company|date|period)\]/g, (m, k: string) => map[k] ?? m);
}
