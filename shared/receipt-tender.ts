import { tryToFils } from "./money";

// Label-anchored readers for the "Net Total" line and for the TENDER lines (cash, card, paid ...)
// and Change/Refund lines of a receipt. A figure is only ever read from the line that carries the
// label, and only when the rest of that line is exactly one whole amount token: an item, discount,
// reference, phone or invoice number on a neighbouring line is never matched. All comparisons are
// in integer fils. Lines are the parser's normalised lines (ASCII digits, base Arabic letters).

const LINE_START = String.raw`^[ \t*#\-•|:]*`;
const CUR_WORDS = /(?:AED|DHS?|USD|EUR|GBP|SAR|د\.?إ|د\.?ا|درهم)/gi;

// "Net Total" (and the Arabic net amount) as the line's own label. "Sub Total", "Total Net" and
// totals that merely contain the words are not this label.
const NET_TOTAL_LABEL = new RegExp(
  `${LINE_START}(?:net[ \\t]+total|صافي[ \\t]+(?:الاجمالي|المبلغ|المجموع))[ \\t:]*`,
  "i"
);

const TENDER_WORD = String.raw`(?:cash|card|visa|master[ \t]*card|amex|apple[ \t]*pay|google[ \t]*pay|samsung[ \t]*pay|gift[ \t]*card|loyalty[ \t]*card|debit|credit|paid|payment|tendered|received|mada)`;
const TENDER_LABEL = new RegExp(
  `${LINE_START}(?:` +
    String.raw`(?:(?:total|amount|grand)[ \t]+)*${TENDER_WORD}(?:[ \t]+(?:${TENDER_WORD}|total|amount|by[ \t]+${TENDER_WORD}))*` +
    "|" +
    String.raw`(?:(?:الاجمالي|اجمالي|المبلغ|المجموع)[ \t]+)?(?:نقدا|نقد|بطاقة|بطاقه|فيزا|ماستر|مدفوع|المدفوع|المبلغ المدفوع)(?:[ \t]+(?:الاجمالي|اجمالي|المدفوع))?` +
    `)[ \\t:]*`,
  "i"
);

// Change handed back, and refunds: never a total.
const CHANGE_LABEL = new RegExp(
  `${LINE_START}(?:(?:total|cash|your|customer)[ \\t]+)?(?:change(?:[ \\t]+due)?|refund(?:ed)?|balance[ \\t]+returned)[ \\t:]*` +
    "|" +
    `${LINE_START}(?:الباقي|الباقي للعميل|المبلغ المسترد|المسترد)[ \\t:]*`,
  "i"
);

/** One whole amount token ("105", "105.00", "1,050.50", "105,00") in fils, else null. */
function wholeAmountFils(token: string): number | null {
  const t = token.trim();
  let normalised: string;
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(t)) normalised = t.replace(/,/g, "");
  else if (/^\d+(?:[.,]\d{1,2})?$/.test(t)) normalised = t.replace(",", ".");
  else return null;
  return tryToFils(normalised);
}

/** The amount on a labelled line (or, when the label stands alone, on a bare-amount next line). */
function labelledAmountFils(
  line: string,
  label: RegExp,
  nextLine: string | undefined
): number | null {
  const m = label.exec(line);
  if (!m) return null;
  const rest = line
    .slice(m[0].length)
    .replace(CUR_WORDS, " ")
    .replace(/\*{2,}[ \t]*\d{2,4}/g, " ")
    .replace(/[؀-ۿ:()]+/g, " ")
    .trim();
  if (rest) return wholeAmountFils(rest);
  if (nextLine === undefined) return null;
  const next = nextLine.replace(CUR_WORDS, " ").trim();
  return wholeAmountFils(next);
}

/** The labelled "Net Total" amount in fils, or null when there is no such line or its figure is unclear. */
export function readNetTotalFils(lines: string[]): number | null {
  for (let i = 0; i < lines.length; i++) {
    if (!NET_TOTAL_LABEL.test(lines[i])) continue;
    const fils = labelledAmountFils(lines[i], NET_TOTAL_LABEL, lines[i + 1]);
    return fils !== null && fils > 0 ? fils : null;
  }
  return null;
}

/**
 * The amounts the customer paid, in fils, read only from tender-labelled lines. With a Change line
 * the paid amount is tendered minus change (a single figure); otherwise each tender line and their
 * sum are candidates (cash plus card). Empty when there is no tender line.
 */
export function readPaidCandidatesFils(lines: string[]): number[] {
  const tenders: number[] = [];
  let change: number | null = null;
  let hasChange = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (CHANGE_LABEL.test(line)) {
      hasChange = true;
      if (change === null) change = labelledAmountFils(line, CHANGE_LABEL, lines[i + 1]);
      continue;
    }
    if (!TENDER_LABEL.test(line)) continue;
    const fils = labelledAmountFils(line, TENDER_LABEL, undefined);
    if (fils !== null && fils > 0) tenders.push(fils);
  }
  if (tenders.length === 0) return [];
  // A Change line whose figure cannot be read (negative, odd format): the amount paid is unknown,
  // and the raw tenders (what was handed over) must not stand in for it.
  if (hasChange && change === null) return [];
  const sum = tenders.reduce((a, b) => a + b, 0);
  // "Change 0.00" means the first tender already covered the total: no figure is derived.
  if (change !== null && change > 0) return sum - change > 0 ? [sum - change] : [];
  return Array.from(new Set([...tenders, sum]));
}

/** Tendered minus change, in fils, when both a tender line and a Change line are printed; else 0. */
export function readTenderMinusChangeFils(lines: string[]): number {
  let hasChange = false;
  for (const line of lines) {
    if (CHANGE_LABEL.test(line)) hasChange = true;
  }
  if (!hasChange) return 0;
  const paid = readPaidCandidatesFils(lines);
  return paid.length === 1 ? paid[0] : 0;
}

/** True for a Change / Refund line: its figure is never a total. */
export function isChangeOrRefundLine(line: string): boolean {
  return CHANGE_LABEL.test(line);
}

/**
 * What a Net Total line means. With VAT on the receipt, a Net Total that, plus VAT, is exactly what
 * was paid is the net (total = Net Total + VAT); otherwise it is the VAT-inclusive total itself.
 */
export function resolveNetTotalFils(
  netFils: number,
  vatFils: number,
  paidCandidates: number[]
): number {
  if (vatFils > 0 && paidCandidates.includes(netFils + vatFils)) return netFils + vatFils;
  return netFils;
}

/**
 * Amounts on a line that is only a currency / "Amount" label and one whole amount ("AED 105.00",
 * "Dhs 105.00", "Amount 105.00", "Amount AED 105.00"). On a receipt with a Net Total line this is
 * where the real total is often printed, so it is a candidate next to the tender amounts.
 */
export function readBareAmountCandidatesFils(lines: string[]): number[] {
  const out: number[] = [];
  const re =
    /^[ \t*#\-•|:]*(?:(?:amount)[ \t:]*)?(?:(?:AED|DHS?)[ \t:]*)?(\d[\d,]*(?:\.\d{1,2})?)[ \t]*$/i;
  const label = /^[ \t*#\-•|:]*(?:amount|aed|dhs?)\b/i;
  for (const line of lines) {
    if (!label.test(line)) continue;
    const m = re.exec(line);
    if (!m) continue;
    const fils = wholeAmountFils(m[1]);
    if (fils !== null && fils > 0) out.push(fils);
  }
  return out;
}

/** True when some line is a Change / Refund line. */
export function hasChangeLine(lines: string[]): boolean {
  return lines.some((l) => CHANGE_LABEL.test(l));
}

/** True when VAT is more than 5/105 of the total (2 fils of rounding allowed): an implausible pair. */
export function vatImplausibleForTotalFils(vatFils: number, totalFils: number): boolean {
  return vatFils * 105 > totalFils * 5 + 210;
}

/**
 * True when a tender-labelled amount (or, with no Change line, a bare amount) is strictly above the Net Total
 * but not Net Total + VAT: cash rounding down, or a tip, delivery or service charge. The Net Total
 * cannot then be trusted as the VAT-inclusive total, so the receipt goes to review.
 */
export function amountOffNetTotalFils(lines: string[], netFils: number, vatFils: number): boolean {
  const candidates = hasChangeLine(lines)
    ? readPaidCandidatesFils(lines)
    : [...readPaidCandidatesFils(lines), ...readBareAmountCandidatesFils(lines)];
  return candidates.some((p) => p > netFils && p !== netFils + vatFils);
}

/**
 * True when a zero-VAT receipt has a tender-labelled amount strictly above the Net Total and no
 * Change line: the tender (cash or card handed over) may be mistaken for the total, and nothing on
 * the receipt confirms the change given. Only tender lines count here, never bare amount lines.
 */
export function tenderAboveNetTotalWithoutChangeFils(lines: string[], netFils: number): boolean {
  if (hasChangeLine(lines)) return false;
  return readPaidCandidatesFils(lines).some((p) => p > netFils);
}

/**
 * The "VAT x 21 = gross" split-tender rule: with a positive VAT, the one printed tender figure or
 * sum whose 5/105 VAT matches it within rounding (VAT is rounded to the fil, so the gross can be
 * 10.5 fils off, 11 allowed). Null when VAT is zero or no figure, or more than one, fits.
 */
export function tenderFittingVatFils(vatFils: number, paidCandidates: number[]): number | null {
  if (vatFils <= 0) return null;
  const fits = paidCandidates.filter((p) => Math.abs(p - vatFils * 21) <= 11);
  return fits.length === 1 ? fits[0] : null;
}
