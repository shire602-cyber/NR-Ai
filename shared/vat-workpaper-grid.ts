import Decimal from "decimal.js";

export type VatRowCategory =
  | "standard_sale"
  | "tourist_refund"
  | "reverse_charge_output"
  | "zero_rated_sale"
  | "exempt_sale"
  | "import"
  | "import_adjustment"
  | "standard_expense"
  | "reverse_charge_input"
  | "import_recovery"
  | "manual_adjustment";

export const vatRowCategories: Array<{ value: VatRowCategory; label: string }> = [
  { value: "standard_sale", label: "Standard sales by emirate" },
  { value: "tourist_refund", label: "Tourist refunds" },
  { value: "reverse_charge_output", label: "Reverse charge output" },
  { value: "zero_rated_sale", label: "Zero-rated supplies" },
  { value: "exempt_sale", label: "Exempt supplies" },
  { value: "import", label: "Imports" },
  { value: "import_adjustment", label: "Import adjustments" },
  { value: "standard_expense", label: "Standard expenses" },
  { value: "reverse_charge_input", label: "Reverse charge input" },
  { value: "import_recovery", label: "Import recovery" },
  { value: "manual_adjustment", label: "Manual adjustment" },
];

export const vatEmirates = [
  { value: "abu_dhabi", label: "Abu Dhabi" },
  { value: "dubai", label: "Dubai" },
  { value: "sharjah", label: "Sharjah" },
  { value: "ajman", label: "Ajman" },
  { value: "umm_al_quwain", label: "Umm Al Quwain" },
  { value: "ras_al_khaimah", label: "Ras Al Khaimah" },
  { value: "fujairah", label: "Fujairah" },
];

export const vat201CopyGroups = [
  {
    title: "Box 1 Standard-Rated Supplies",
    fields: [
      ["box1aAbuDhabiAmount", "1a Abu Dhabi amount"],
      ["box1aAbuDhabiVat", "1a Abu Dhabi VAT"],
      ["box1aAbuDhabiAdj", "1a Abu Dhabi adjustment"],
      ["box1bDubaiAmount", "1b Dubai amount"],
      ["box1bDubaiVat", "1b Dubai VAT"],
      ["box1bDubaiAdj", "1b Dubai adjustment"],
      ["box1cSharjahAmount", "1c Sharjah amount"],
      ["box1cSharjahVat", "1c Sharjah VAT"],
      ["box1cSharjahAdj", "1c Sharjah adjustment"],
      ["box1dAjmanAmount", "1d Ajman amount"],
      ["box1dAjmanVat", "1d Ajman VAT"],
      ["box1dAjmanAdj", "1d Ajman adjustment"],
      ["box1eUmmAlQuwainAmount", "1e UAQ amount"],
      ["box1eUmmAlQuwainVat", "1e UAQ VAT"],
      ["box1eUmmAlQuwainAdj", "1e UAQ adjustment"],
      ["box1fRasAlKhaimahAmount", "1f RAK amount"],
      ["box1fRasAlKhaimahVat", "1f RAK VAT"],
      ["box1fRasAlKhaimahAdj", "1f RAK adjustment"],
      ["box1gFujairahAmount", "1g Fujairah amount"],
      ["box1gFujairahVat", "1g Fujairah VAT"],
      ["box1gFujairahAdj", "1g Fujairah adjustment"],
    ],
  },
  {
    title: "Boxes 2-8 Outputs",
    fields: [
      ["box2TouristRefundAmount", "2 Tourist refund amount"],
      ["box2TouristRefundVat", "2 Tourist refund VAT"],
      ["box3ReverseChargeAmount", "3 Reverse charge amount"],
      ["box3ReverseChargeVat", "3 Reverse charge VAT"],
      ["box4ZeroRatedAmount", "4 Zero-rated amount"],
      ["box5ExemptAmount", "5 Exempt amount"],
      ["box6ImportsAmount", "6 Imports amount"],
      ["box6ImportsVat", "6 Imports VAT"],
      ["box7ImportsAdjAmount", "7 Import adjustment amount"],
      ["box7ImportsAdjVat", "7 Import adjustment VAT"],
      ["box8TotalAmount", "8 Total output amount"],
      ["box8TotalVat", "8 Total output VAT"],
      ["box8TotalAdj", "8 Total output adjustment"],
    ],
  },
  {
    title: "Boxes 9-14 Inputs And Net VAT",
    fields: [
      ["box9ExpensesAmount", "9 Standard expenses amount"],
      ["box9ExpensesVat", "9 Standard expenses input VAT"],
      ["box9ExpensesAdj", "9 Standard expenses adjustment"],
      ["box10ReverseChargeAmount", "10 Reverse charge input amount"],
      ["box10ReverseChargeVat", "10 Reverse charge input VAT"],
      ["box11TotalAmount", "11 Total input amount"],
      ["box11TotalVat", "11 Total recoverable VAT"],
      ["box11TotalAdj", "11 Total input adjustment"],
      ["box12TotalDueTax", "12 Total due tax"],
      ["box13RecoverableTax", "13 Total recoverable tax"],
      ["box14PayableTax", "14 Payable tax"],
    ],
  },
] as const;

export interface ParsedVatPasteRow {
  /** null when the category text is not recognised: the row is blocked from import. */
  rowCategory: VatRowCategory | null;
  vat201Box?: string | null;
  invoiceNumber: string | null;
  documentDate: string | null;
  counterpartyName: string | null;
  counterpartyTrn: string | null;
  emirate: string | null;
  taxableAmount: number;
  vatAmount: number;
  grossAmount: number;
  adjustmentAmount: number;
  status: "approved" | "draft" | "excluded";
  sourceMethod: "import";
  notes: string | null;
  auditReason: string;
  /** Problems found while reading the row. Strip with `vatRowImportPayload` before saving. */
  issues: VatRowIssue[];
}

export type VatRowIssueField =
  | "category"
  | "taxableAmount"
  | "vatAmount"
  | "grossAmount"
  | "adjustmentAmount";

export interface VatRowIssue {
  field: VatRowIssueField;
  code: "invalid_amount" | "unknown_category";
  /** The cell text as typed, for the message. */
  raw: string;
  /** 1-based data row (the header line is not counted). */
  row: number;
}

/**
 * Rows that must not be saved at all: an amount could not be read, or the category is unknown.
 * No category is ever guessed or filled in; the user fixes the text or picks a category.
 */
export function vatRowHasBlockingIssue(row: { issues: VatRowIssue[] }): boolean {
  return row.issues.length > 0;
}

/** Data rows (1-based) with an issue of the given code, for the "fix these rows" message. */
export function vatIssueRows(
  rows: Array<{ issues: VatRowIssue[] }>,
  code: VatRowIssue["code"]
): number[] {
  const out = new Set<number>();
  for (const row of rows) {
    for (const issue of row.issues) if (issue.code === code) out.add(issue.row);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Payload for the rows API: drops `issues` (the API bodies are strict). A row with an issue
 * cannot be turned into a payload; callers block the import first.
 */
export function vatRowImportPayload(row: ParsedVatPasteRow) {
  if (row.issues.length > 0 || !row.rowCategory) {
    throw new Error("VAT row has unresolved issues and cannot be imported");
  }
  const { issues: _issues, rowCategory, ...rest } = row;
  return { ...rest, rowCategory };
}

function compactKey(value: string | undefined) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[#.()]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function keySlug(value: string | undefined) {
  return compactKey(value).replace(/ /g, "_");
}

function parseDelimitedVatLine(line: string) {
  if (line.includes("\t")) return line.split("\t").map((cell) => cell.trim());
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"' && line[i + 1] === '"') {
      current += '"';
      i += 1;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function moneyFromCell(
  value: string | undefined,
  field: VatRowIssueField,
  issues: VatRowIssue[],
  row: number
): number {
  const result = evaluateAmountStrict(value);
  if (result.error) {
    issues.push({ field, code: "invalid_amount", raw: String(value ?? "").trim(), row });
    return 0;
  }
  return result.value ?? 0;
}

function dateFromCell(value: string | undefined) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const dmy = raw.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (dmy) {
    const [, day, month, year] = dmy;
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  return raw;
}

const AmountDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

/**
 * Default 5% VAT on a taxable amount, in integer fils, rounded half-up (0.70 gives 0.04).
 * Uses this module's own Decimal clone, not shared/money, so the client chunk graph is unchanged.
 */
export function defaultVatAmount(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  const fils = new AmountDecimal(amount).times(100).toDecimalPlaces(0);
  if (fils.lte(0)) return 0;
  return fils.times(5).div(100).toDecimalPlaces(0).div(100).toNumber();
}

function roundAmount(value: Decimal): number {
  const rounded = value.toDecimalPlaces(2).toNumber();
  return Number.isFinite(rounded) && rounded !== 0 ? rounded : 0;
}

/**
 * Evaluate an amount the user typed, allowing simple arithmetic so the field
 * doubles as a calculator: "7800+1850" → 9650, "100*1.05" → 105, "(20+5)/2" →
 * 12.5. Strips AED / currency symbols, thousands separators and spaces, and
 * accepts Arabic-Indic digits. Supports + - * / and parentheses with a small
 * recursive-descent parser (no eval). Anything malformed returns 0 here; callers that save
 * the value must use `evaluateAmountStrict`, which reports the error instead.
 */
export function evaluateAmountExpression(input: string | number | null | undefined): number {
  return evaluateAmountStrict(input).value ?? 0;
}

export interface AmountEvaluation {
  /** null for an empty cell or an unreadable one. */
  value: number | null;
  /** true when non-empty input could not be read as an amount. */
  error: boolean;
}

/** Like `evaluateAmountExpression`, but an empty cell is `{ value: null }` and junk is an error. */
export function evaluateAmountStrict(input: string | number | null | undefined): AmountEvaluation {
  const bad: AmountEvaluation = { value: null, error: true };
  if (typeof input === "number") {
    return Number.isFinite(input)
      ? { value: roundAmount(new AmountDecimal(input)), error: false }
      : bad;
  }
  const raw = String(input ?? "").trim();
  if (!raw) return { value: null, error: false };

  // Normalise Arabic-Indic digits and the Arabic decimal/thousands marks.
  const ARABIC = "٠١٢٣٤٥٦٧٨٩";
  const spaced = raw
    .replace(/[٠-٩]/g, (d) => String(ARABIC.indexOf(d)))
    .replace(/٫/g, ".") // Arabic decimal separator
    .replace(/aed|د\.إ|dhs?/gi, "")
    .replace(/\s/g, "");
  // A comma is only a thousands separator: "1,250" or "1,250.50". A decimal
  // comma ("12,50"), a comma after the dot ("1.250,50") or uneven groups
  // would silently read as the wrong number, so they are unreadable.
  for (const run of spaced.match(/[0-9.,،٬]+/g) ?? []) {
    if (/[,،٬]/.test(run) && !/^[0-9]{1,3}(?:[,،٬][0-9]{3})+(?:\.[0-9]*)?$/.test(run)) return bad;
  }
  const s = spaced.replace(/[,،٬]/g, "");
  if (!s) return bad;

  // Only digits, decimal points and the four operators / parentheses are valid.
  // Anything else is malformed → 0 (no eval, no guessing a number out of junk).
  if (!/^[0-9+\-*/().]+$/.test(s)) return bad;

  let i = 0;
  const parseExpression = (): Decimal => {
    let value = parseTerm();
    while (s[i] === "+" || s[i] === "-") {
      const op = s[i++];
      const rhs = parseTerm();
      value = op === "+" ? value.plus(rhs) : value.minus(rhs);
    }
    return value;
  };
  const parseTerm = (): Decimal => {
    let value = parseFactor();
    while (s[i] === "*" || s[i] === "/") {
      const op = s[i++];
      const rhs = parseFactor();
      value = op === "*" ? value.times(rhs) : value.dividedBy(rhs);
    }
    return value;
  };
  const parseFactor = (): Decimal => {
    if (s[i] === "+") {
      i++;
      return parseFactor();
    }
    if (s[i] === "-") {
      i++;
      return parseFactor().negated();
    }
    if (s[i] === "(") {
      i++;
      const v = parseExpression();
      if (s[i] !== ")") throw new Error("unbalanced");
      i++;
      return v;
    }
    let num = "";
    while (i < s.length && /[0-9.]/.test(s[i])) num += s[i++];
    if (num === "" || num === ".") throw new Error("bad number");
    return new AmountDecimal(num);
  };

  try {
    const result = parseExpression();
    if (i !== s.length || !result.isFinite()) return bad; // trailing garbage or x/0 → reject
    return { value: roundAmount(result), error: false };
  } catch {
    return bad;
  }
}

/** Maps typed category text to a category; null when it is not recognised (never a silent default). */
export function normalizeVatRowCategory(value: string | undefined): VatRowCategory | null {
  const normalized = keySlug(value);
  const direct = classifyVatCategorySlug(normalized);
  if (direct) return direct;
  // A trailing emirate name ("Standard-rated expense (Dubai)", "Zero-rated sale - Sharjah") is
  // harmless noise; remove it and classify what is left with the same strict rules. Only a known
  // emirate is removed, never other words, so a typo or a negation in a suffix is not dropped.
  for (const emirate of vatEmirates) {
    const suffix = `_${emirate.value}`;
    if (normalized.endsWith(suffix) && normalized.length > suffix.length) {
      return classifyVatCategorySlug(normalized.slice(0, -suffix.length));
    }
  }
  return null;
}

function classifyVatCategorySlug(normalized: string): VatRowCategory | null {
  const match = vatRowCategories.find(
    (category) => category.value === normalized || keySlug(category.label) === normalized
  );
  if (match) return match.value;

  // Beyond exact value/label matches only whole words are used, never substrings, and any
  // wording that mixes sale and purchase sides, or negates a category, is not guessed.
  const words = new Set(
    normalized
      .split("_")
      .filter(Boolean)
      .map((word) => word.replace(/s$/, ""))
  );
  const has = (...list: string[]) => list.some((word) => words.has(word));
  // Any word outside the VAT vocabulary (a typo such as "standrd") makes the text unknown.
  const VOCABULARY = new Set([
    "standard",
    "rated",
    "rate",
    "zero",
    "exempt",
    "sale",
    "output",
    "expense",
    "purchase",
    "input",
    "import",
    "recovery",
    "recoverie",
    "adjust",
    "adjustment",
    "reverse",
    "charge",
    "supply",
    "supplie",
    "vat",
    "tourist",
    "refund",
    "manual",
    "by",
    "emirate",
    "export",
    "0",
    "5",
  ]);
  for (const word of words) if (!VOCABULARY.has(word)) return null;
  if (has("non", "not", "blocked", "disallowed", "nonrecoverable", "unrecoverable")) return null;
  if (words.has("out") && words.has("scope")) return null;

  // Exports may be zero-rated or standard-rated: without an explicit rate word, do not pick one.
  if (words.has("export") && !has("zero", "0", "standard", "5")) return null;

  const purchaseSide = has("purchase", "expense", "input");
  if (words.has("reverse") && words.has("charge")) {
    return purchaseSide ? "reverse_charge_input" : "reverse_charge_output";
  }
  // Substring on purpose: "wholesale purchase" mixes sides and must not be guessed either way.
  const saleSide = ["zero", "exempt", "sale", "output"].some((word) => normalized.includes(word));
  if (saleSide && purchaseSide) return null;
  if (words.has("zero")) return "zero_rated_sale";
  if (words.has("exempt")) return "exempt_sale";
  if (words.has("import") && has("recovery", "recoverie")) return "import_recovery";
  if (words.has("import") && has("adjust", "adjustment")) return "import_adjustment";
  if (words.has("import")) return "import";
  if (has("sale", "output")) return "standard_sale";
  if (has("expense", "purchase")) return "standard_expense";
  return null;
}

export function vatRowCategoryLabel(value: string | undefined) {
  return vatRowCategories.find((category) => category.value === value)?.label ?? value ?? "Unknown";
}

const headerAliases: Record<string, string[]> = {
  category: ["category", "row category", "vat category", "source category", "type"],
  vat201Box: ["vat 201 box", "vat box", "fta box", "box"],
  invoiceNumber: [
    "invoice no",
    "invoice number",
    "invoice",
    "bill no",
    "document no",
    "doc no",
    "sr number",
    "sr. number",
    "serial number",
    "reference",
    "ref",
  ],
  documentDate: ["date", "invoice date", "bill date", "document date", "doc date"],
  counterpartyName: [
    "customer vendor",
    "customer/vendor",
    "customer",
    "vendor",
    "supplier",
    "counterparty",
    "party",
    "name",
  ],
  counterpartyTrn: [
    "trn",
    "tax registration number",
    "counterparty trn",
    "supplier trn",
    "customer trn",
  ],
  emirate: ["emirate", "place of supply", "place", "pos"],
  taxableAmount: [
    "taxable",
    "taxable amount",
    "taxable aed",
    "net amount",
    "net",
    "amount before vat",
    "amount",
  ],
  vatAmount: ["vat", "vat amount", "vat aed", "tax amount", "output vat", "input vat"],
  grossAmount: ["gross", "gross amount", "gross aed", "total", "invoice total", "bill total"],
  adjustmentAmount: ["adjustment", "adjustment amount", "adjustment aed", "adj"],
  notes: ["notes", "description", "memo", "remarks"],
  status: ["status", "row status"],
};

function headerIndex(headerCells: string[], field: keyof typeof headerAliases) {
  const aliases = new Set(headerAliases[field].map(compactKey));
  return headerCells.findIndex((cell) => aliases.has(compactKey(cell)));
}

function recognisedVatHeaderCount(cells: string[]) {
  const keys = Object.keys(headerAliases) as Array<keyof typeof headerAliases>;
  return keys.filter((key) => headerIndex(cells, key) >= 0).length;
}

function hasRecognisedVatHeader(cells: string[]) {
  return recognisedVatHeaderCount(cells) > 0;
}

/**
 * T-735: how many leading lines are searched for the header row. The workpaper export starts
 * with a title block (title, client/TRN, period, status) before its header.
 */
const HEADER_SCAN_LINES = 15;
/** A header found below line 1 must name this many columns, so a "Client / TRN" line is not one. */
const MIN_BLOCK_HEADER_COLUMNS = 3;

function pickCell(
  cells: string[],
  headerCells: string[] | null,
  field: keyof typeof headerAliases,
  fallbackIndex: number
) {
  if (headerCells) {
    const index = headerIndex(headerCells, field);
    return index >= 0 ? cells[index] : undefined;
  }
  return cells[fallbackIndex];
}

function importStatus(
  rawStatus: string | undefined,
  hasIssues: boolean,
  headerCells: string[] | null
): "approved" | "draft" | "excluded" {
  if (headerCells && headerIndex(headerCells, "status") >= 0) {
    const status = compactKey(rawStatus);
    if (status === "excluded") return "excluded";
    if (status !== "approved") return "draft";
  }
  return hasIssues ? "draft" : "approved";
}

/**
 * `opts.fallbackCategory` is the category the user picked in the form. It applies only when the
 * paste has no category column (no category header; for a headerless paste, column 1 is not a
 * known category). With a category column an unknown value stays a blocking issue.
 */
export function parseVatPasteRows(
  text: string,
  defaultEmirate: string,
  opts: { fallbackCategory?: VatRowCategory } = {}
): ParsedVatPasteRow[] {
  // Only the line ending is removed: leading empty tab cells (an empty category) must stay so the
  // columns keep their positions. Entirely blank lines are skipped.
  const numbered = text
    .split(/\r?\n/)
    .map((line, i) => ({ line, lineNumber: i + 1 }))
    .filter((entry) => entry.line.trim() !== "");
  const lines = numbered.map((entry) => entry.line);
  if (lines.length === 0) return [];

  // Line 1 is a header as soon as it names one known column (plain files, unchanged). Failing
  // that, a header within the first lines that names several columns ends a title block (the
  // export's own layout), so an exported workpaper reads back in. The block above it is
  // dropped, and so are the single-value section rows between the data (merged cells) and the totals line.
  const firstCells = parseDelimitedVatLine(lines[0]);
  let headerLine = hasRecognisedVatHeader(firstCells) ? 0 : -1;
  if (headerLine < 0) {
    const limit = Math.min(lines.length, HEADER_SCAN_LINES);
    for (let i = 1; i < limit; i += 1) {
      if (recognisedVatHeaderCount(parseDelimitedVatLine(lines[i])) >= MIN_BLOCK_HEADER_COLUMNS) {
        headerLine = i;
        break;
      }
    }
  }
  const headerCells = headerLine >= 0 ? parseDelimitedVatLine(lines[headerLine]) : null;
  const rows = (headerLine >= 0 ? numbered.slice(headerLine + 1) : numbered)
    .map((entry, index) => ({
      line: entry.line,
      // Plain files count from the first data row; an exported workpaper reports the line it
      // sits on (the sheet row, since blank sheet rows are kept as blank lines).
      rowNumber: headerLine > 0 ? entry.lineNumber : index + 1,
    }))
    .filter(({ line }) => {
      if (headerLine <= 0) return true;
      const filled = parseDelimitedVatLine(line).filter((cell) => cell !== "");
      // The export ends with a "Totals (approved rows)" line, which is not a data row.
      if (filled.some((cell) => cell.toLowerCase().startsWith("totals ("))) return false;
      // A section row (one category label, merged across the sheet) is skipped; any other
      // single-value row stays so it is reported as an unreadable row, not dropped.
      if (filled.length > 0 && new Set(filled).size === 1 && normalizeVatRowCategory(filled[0])) {
        return false;
      }
      return true;
    });

  return rows
    .map(({ line, rowNumber }) => {
      const cells = parseDelimitedVatLine(line);
      const issues: VatRowIssue[] = [];
      const taxableAmount = moneyFromCell(
        pickCell(cells, headerCells, "taxableAmount", 6),
        "taxableAmount",
        issues,
        rowNumber
      );
      const vatAmount = moneyFromCell(
        pickCell(cells, headerCells, "vatAmount", 7),
        "vatAmount",
        issues,
        rowNumber
      );
      const adjustmentAmount = moneyFromCell(
        pickCell(cells, headerCells, "adjustmentAmount", 10),
        "adjustmentAmount",
        issues,
        rowNumber
      );
      const explicitGross = moneyFromCell(
        pickCell(cells, headerCells, "grossAmount", 8),
        "grossAmount",
        issues,
        rowNumber
      );
      const grossAmount = explicitGross || taxableAmount + vatAmount + adjustmentAmount;
      const rawCategory = pickCell(cells, headerCells, "category", 0);
      const parsedCategory = normalizeVatRowCategory(rawCategory);
      // With a header, the category column exists only if the header names one. A headerless
      // paste has the category in column 1 by position, so the fallback applies only when that
      // cell is empty; any other text that does not normalise is an unknown category.
      const hasCategoryColumn = headerCells
        ? headerIndex(headerCells, "category") >= 0
        : String(rawCategory ?? "").trim() !== "";
      const rowCategory =
        !hasCategoryColumn && opts.fallbackCategory ? opts.fallbackCategory : parsedCategory;
      if (!rowCategory) {
        issues.push({
          field: "category",
          code: "unknown_category",
          raw: (rawCategory ?? "").trim(),
          row: rowNumber,
        });
      }

      return {
        rowCategory,
        vat201Box: pickCell(cells, headerCells, "vat201Box", 11) || null,
        invoiceNumber: pickCell(cells, headerCells, "invoiceNumber", 1) || null,
        documentDate: dateFromCell(pickCell(cells, headerCells, "documentDate", 2)),
        counterpartyName: pickCell(cells, headerCells, "counterpartyName", 3) || null,
        counterpartyTrn: pickCell(cells, headerCells, "counterpartyTrn", 4) || null,
        emirate: pickCell(cells, headerCells, "emirate", 5) || defaultEmirate || null,
        taxableAmount,
        vatAmount,
        grossAmount,
        adjustmentAmount,
        // A row we could not fully read is never approved on import. With a Status column (the
        // export's), only an "approved" row is approved, "excluded" stays excluded and anything
        // else (draft, in review, blank) is imported as a draft: never promoted.
        status: importStatus(
          headerCells ? pickCell(cells, headerCells, "status", -1) : undefined,
          issues.length > 0,
          headerCells
        ),
        sourceMethod: "import" as const,
        notes: pickCell(cells, headerCells, "notes", 9) || null,
        auditReason: "Bulk pasted by bookkeeper",
        issues,
      };
    })
    .filter(
      (row) =>
        row.issues.some((issue) => issue.code === "invalid_amount") ||
        row.invoiceNumber ||
        row.counterpartyName ||
        row.taxableAmount ||
        row.vatAmount ||
        row.grossAmount
    );
}
