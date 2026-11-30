import { formatMessage } from "@/lib/i18n";

type Catalog = Record<string, string | undefined>;

/** Grouped label `exchangeRates.<group>.<value>`; an unknown value shows as it is. */
function groupLabel(t: Catalog, group: string, value: string): string {
  const key = `exchangeRates.${group}.${value}`;
  const text = t[key];
  return text && text !== key ? text : value;
}

/**
 * G9: the FX service words its warnings in English. Known shapes are re-worded in Arabic from
 * the catalog (pairs and dates stay as they are); anything else is shown unchanged. The service
 * joins several warnings with a space ("No closing rate for USD/AED; the spot rate was used.
 * Rate USD/AED is 10 days old ..."), so each sentence is matched on its own (T-093).
 */
export function localizeFxWarning(warning: string, locale: string, t: Catalog): string {
  if (locale !== "ar") return warning;
  return warning
    .split(/(?<=\.) (?=(?:No|Rate) )/)
    .map((sentence) => localizeFxSentence(sentence, t))
    .join(" ");
}

function localizeFxSentence(warning: string, t: Catalog): string {
  const fallback = /^No (\w+) rate for ([A-Z]{3})\/([A-Z]{3}); the spot rate was used\.$/.exec(
    warning
  );
  if (fallback) {
    const kind =
      fallback[1] === "closing" || fallback[1] === "average"
        ? groupLabel(t, "rt", fallback[1])
        : fallback[1];
    return formatMessage(t["exchangeRates.warnFallback"], {
      kind,
      from: fallback[2],
      to: fallback[3],
    });
  }
  const missing = /^No ([A-Z]{3})→([A-Z]{3}) exchange rate on or before (\S+)$/.exec(warning);
  if (missing) {
    return formatMessage(t["exchangeRates.warnMissing"], {
      from: missing[1],
      to: missing[2],
      date: missing[3],
    });
  }
  const stale =
    /^Rate ([A-Z]{3})\/([A-Z]{3}) is (\d+) days old \(dated (\S+)\); the proximity limit is (\d+) days\.$/.exec(
      warning
    );
  if (stale) {
    return formatMessage(t["exchangeRates.warnStale"], {
      from: stale[1],
      to: stale[2],
      age: stale[3],
      date: stale[4],
      limit: stale[5],
    });
  }
  return warning;
}
