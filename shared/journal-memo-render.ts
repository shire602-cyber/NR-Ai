// Rendering of system journal descriptions (shared by the client UI and the server exports).
// System-generated journal memos are written by the server in English. Entries posted after
// migration 0131 also carry `memoKey` + `memoParams` (shared/journal-memo.ts): in Arabic mode the
// UI renders them straight from the catalog (`journal.memo.<key>`). Older rows have no key, so the
// UI rebuilds the known shapes by matching the English text (shapes generated from the shared
// template registry, then the hand-written shapes below) and keeps the document number / party
// name from the server text. Memos typed by a person, and any shape not listed, are unchanged.
// Journal LINES (migration 0132) carry `lineKey` + `lineParams` the same way and render from
// `journal.memo.line.<key>`; lines posted earlier fall back to the same pattern matcher.
import {
  JOURNAL_DOC_TEMPLATES,
  JOURNAL_LINE_TEMPLATES,
  JOURNAL_MEMO_TEMPLATES,
  fillJournalMemo,
  isJournalLineKey,
  isJournalMemoKey,
  journalLineCatalogKey,
  journalMemoCatalogKey,
} from "./journal-memo";

/** `{name}` substitution with the document-word catalog (`journal.memo.doc.<kind>`). */
const formatMessage = (
  template: string | undefined,
  values: Record<string, string>,
  t: Record<string, string>
): string => (typeof template === "string" ? fillJournalMemo(template, values, t) : "");

type Translations = Record<string, string>;

interface MemoShape {
  /** Matches the English server text; capture groups feed the template placeholders in order. */
  pattern: RegExp;
  key: string;
  params: string[];
}

// Not UI copy: these are matched, never displayed.
const SHAPES: MemoShape[] = [
  {
    pattern: /^Sales Invoice (\S+) - (.*)$/,
    key: "journal.memo.salesInvoice",
    params: ["ref", "party"],
  },
  { pattern: /^Debit Note (\S+) - (.*)$/, key: "journal.memo.debitNote", params: ["ref", "party"] },
  {
    pattern: /^Payment received for Invoice (\S+) - (\w+)$/,
    key: "journal.memo.paymentReceived",
    params: ["ref", "method"],
  },
  {
    pattern: /^Cost of goods sold - Invoice (\S+)$/,
    key: "journal.memo.cogs",
    params: ["ref"],
  },
  {
    pattern: /^Vendor Bill (\S+) - (.*)$/,
    key: "journal.memo.vendorBill",
    params: ["ref", "party"],
  },
  {
    pattern: /^Payment - Bill (\S+) - (.*)$/,
    key: "journal.memo.billPayment",
    params: ["ref", "party"],
  },
  { pattern: /^Receipt: (.*)$/, key: "journal.memo.receipt", params: ["party"] },
  // Sweep: AI bank categorisation memos (server/services/autonomous-gl.service.ts).
  {
    pattern: /^AI Draft \(review required\): (.*)$/,
    key: "journal.memo.aiDraft",
    params: ["party"],
  },
  { pattern: /^AI GL \(reviewed\): (.*)$/, key: "journal.memo.aiReviewed", params: ["party"] },
  // Step 1 / F9: system memos of inventory, capitalisation, expense claims, credit-note reversals
  // and payment-gateway fees (server/services/inventory, fixed-assets, expense-claims.routes,
  // invoice-posting, payments). The reversal shape must match before the generic credit note.
  {
    pattern: /^Credit Note (\S+) - reversal of Invoice (\S+)$/,
    key: "journal.memo.creditNoteReversal",
    params: ["ref", "invoice"],
  },
  {
    pattern: /^Inventory purchase - (.*)$/,
    key: "journal.memo.inventoryPurchase",
    params: ["ref"],
  },
  { pattern: /^Inventory sale - (.*)$/, key: "journal.memo.inventorySale", params: ["ref"] },
  {
    pattern: /^Inventory adjustment - (.*)$/,
    key: "journal.memo.inventoryAdjustment",
    params: ["ref"],
  },
  { pattern: /^Inventory opening - (.*)$/, key: "journal.memo.inventoryOpening", params: ["ref"] },
  {
    pattern: /^Inventory write-down reversal - (.*?): (.*)$/,
    key: "journal.memo.inventoryWriteDownReversal",
    params: ["ref", "reason"],
  },
  {
    pattern: /^Inventory write-down - (.*?): (.*)$/,
    key: "journal.memo.inventoryWriteDown",
    params: ["ref", "reason"],
  },
  {
    pattern: /^Inventory reversal adjustment - (.*)$/,
    key: "journal.memo.inventoryReversalAdjustment",
    params: ["ref"],
  },
  { pattern: /^Capitalization: (.*)$/, key: "journal.memo.capitalization", params: ["ref"] },
  {
    pattern: /^Expense claim (\S+) approved$/,
    key: "journal.memo.expenseClaimApproved",
    params: ["ref"],
  },
  {
    pattern: /^Expense claim (\S+) reimbursed$/,
    key: "journal.memo.expenseClaimReimbursed",
    params: ["ref"],
  },
  {
    pattern: /^Payment gateway fee \((\w+)\) for link \S+$/,
    key: "journal.memo.gatewayFee",
    params: ["provider"],
  },
  {
    pattern: /^Credit note (\S+) - (.*)$/i,
    key: "journal.memo.creditNote",
    params: ["ref", "party"],
  },
  { pattern: /^Depreciation: (.*)$/, key: "journal.memo.depreciation", params: ["party"] },
  {
    pattern: /^Year-end close FY (.*)$/,
    key: "journal.memo.yearEndClose",
    params: ["ref"],
  },
  // X6b: inventory, payroll and bill posting descriptions (also used as line descriptions).
  { pattern: /^Opening stock - (.*)$/, key: "journal.memo.openingStock", params: ["ref"] },
  { pattern: /^Opening stock$/, key: "journal.memo.openingStockLine", params: [] },
  {
    pattern: /^Opening stock valuation - (.*)$/,
    key: "journal.memo.openingStockValuation",
    params: ["ref"],
  },
  {
    pattern: /^Opening stock valuation backfill$/,
    key: "journal.memo.openingStockBackfill",
    params: [],
  },
  {
    pattern: /^Opening stock valuation$/,
    key: "journal.memo.openingStockValuationLine",
    params: [],
  },
  {
    pattern: /^Payroll (\S+) - (\d+) employee\(s\)$/,
    key: "journal.memo.payrollRun",
    params: ["label", "n"],
  },
  {
    pattern: /^Salary payment - payroll (\S+)$/,
    key: "journal.memo.salaryPayment",
    params: ["label"],
  },
  {
    pattern: /^End-of-service settlement payment - (.*)$/,
    key: "journal.memo.eosSettlementPayment",
    params: ["party"],
  },
  {
    pattern: /^End-of-service settlement - (.*)$/,
    key: "journal.memo.eosSettlement",
    params: ["party"],
  },
  {
    pattern: /^Salaries & wages - payroll (\S+)(.*)$/,
    key: "journal.memo.payrollSalaries",
    params: ["label", "rest"],
  },
  {
    pattern: /^Employer pension contribution \(GPSSA\) - payroll (\S+)(.*)$/,
    key: "journal.memo.payrollEmployerPension",
    params: ["label", "rest"],
  },
  {
    pattern: /^End-of-service gratuity accrual - payroll (\S+)(.*)$/,
    key: "journal.memo.payrollGratuityAccrual",
    params: ["label", "rest"],
  },
  {
    pattern: /^Net salaries payable - payroll (\S+)$/,
    key: "journal.memo.payrollNetPayable",
    params: ["label"],
  },
  {
    pattern: /^Pension payable to GPSSA \(employee \+ employer\) - payroll (\S+)$/,
    key: "journal.memo.payrollPensionPayable",
    params: ["label"],
  },
  {
    pattern: /^Payroll deductions payable - payroll (\S+)$/,
    key: "journal.memo.payrollDeductionsPayable",
    params: ["label"],
  },
  {
    pattern: /^End-of-service gratuity provision - payroll (\S+)$/,
    key: "journal.memo.payrollGratuityProvision",
    params: ["label"],
  },
  { pattern: /^Input VAT - Bill (\S+)$/, key: "journal.memo.billInputVat", params: ["ref"] },
  {
    pattern: /^Reverse-charge output VAT - Bill (\S+)$/,
    key: "journal.memo.billReverseChargeVat",
    params: ["ref"],
  },
  {
    pattern: /^Settle A\/P - Bill (\S+) - (.*)$/,
    key: "journal.memo.billSettleAp",
    params: ["ref", "party"],
  },
  {
    pattern: /^Payment to (.*) - Bill (\S+)$/,
    key: "journal.memo.billPaymentTo",
    params: ["party", "ref"],
  },
  { pattern: /^Realised FX loss - Bill (\S+)$/, key: "journal.memo.billFxLoss", params: ["ref"] },
  { pattern: /^Realised FX gain - Bill (\S+)$/, key: "journal.memo.billFxGain", params: ["ref"] },
  { pattern: /^Bill (\S+) - (.*)$/, key: "journal.memo.billLine", params: ["ref", "party"] },
];

const METHOD_KEYS: Record<string, string> = {
  bank: "journal.memo.method.bank",
  cash: "journal.memo.method.cash",
  cheque: "journal.memo.method.cheque",
  online: "journal.memo.method.online",
  card: "journal.memo.method.card",
  bank_reconciliation: "journal.memo.method.bank_reconciliation",
  bank_transfer: "journal.memo.method.bank_transfer",
  credit_card: "journal.memo.method.credit_card",
  wire: "journal.memo.method.wire",
  customer_deposit: "journal.memo.method.customer_deposit",
  credit_note: "journal.memo.method.credit_note",
  rule: "journal.memo.method.rule",
  keyword: "journal.memo.method.keyword",
  statistical: "journal.memo.method.statistical",
  openai: "journal.memo.method.openai",
};

const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A matcher for one registry template: literal text, `{name}` -> lazy capture. */
function shapeFromTemplate(catalogKey: string, template: string): MemoShape {
  const params: string[] = [];
  const source = template
    .split(/(\{\w+\})/)
    .map((part) => {
      const m = part.match(/^\{(\w+)\}$/);
      if (!m) return escapeRegExp(part);
      params.push(m[1]);
      return "(.*?)";
    })
    .join("");
  return { pattern: new RegExp(`^${source}$`), key: catalogKey, params };
}

const literalLength = (template: string) => template.replace(/\{\w+\}/g, "").length;

// Generated shapes first, most specific (longest literal text) first, so "Depreciation: X (3/2026,
// catch-up)" wins over the generic "Depreciation: X"; the hand-written shapes stay as a fallback.
const GENERATED_SHAPES: MemoShape[] = [
  ...Object.entries(JOURNAL_MEMO_TEMPLATES).map(([k, tpl]) => ({
    tpl: tpl as string,
    shape: shapeFromTemplate(journalMemoCatalogKey(k), tpl),
  })),
  ...Object.entries(JOURNAL_LINE_TEMPLATES).map(([k, tpl]) => ({
    tpl: tpl as string,
    shape: shapeFromTemplate(`journal.memo.line.${k}`, tpl),
  })),
]
  .sort((a, b) => literalLength(b.tpl) - literalLength(a.tpl))
  .map((x) => x.shape);

const ALL_SHAPES: MemoShape[] = [...GENERATED_SHAPES, ...SHAPES];

// English document labels ("Bill BILL-1", "PO PO-7 receipt") of a row with no stored key, as a
// matcher over JOURNAL_DOC_TEMPLATES, so the document word is rendered in Arabic too.
const DOC_SHAPES = Object.entries(JOURNAL_DOC_TEMPLATES)
  .filter(([kind]) => kind !== "text")
  .map(([kind, tpl]) => ({
    kind,
    pattern: new RegExp(`^${escapeRegExp(tpl).replace("\\{ref\\}", "(.+?)")}$`),
    hasRef: tpl.includes("{ref}"),
  }))
  .sort((a, b) => b.kind.length - a.kind.length);

/**
 * A catalog entry, or undefined when it is not loaded. The client's lookup view of a catalog that
 * is still loading echoes the key for a missing entry (so `t[key]` is never undefined); that echo
 * must never be rendered as the template (it printed `journal.memo.line.docOnly` on screen).
 */
function catalogText(t: Translations, key: string): string | undefined {
  const value = t[key];
  return value && value !== key ? value : undefined;
}

function localizeValues(t: Translations, values: Record<string, string>): Record<string, string> {
  if (values.doc && !values.docKind) {
    for (const shape of DOC_SHAPES) {
      const m = values.doc.match(shape.pattern);
      if (!m) continue;
      values.docKind = shape.kind;
      if (shape.hasRef) values.ref = m[1];
      break;
    }
  }
  if (values.method) {
    const methodKey = METHOD_KEYS[values.method.toLowerCase()];
    values.method = (methodKey && catalogText(t, methodKey)) || values.method;
  }
  return values;
}

/** The stored key + params of an entry, when the server wrote them. */
export interface JournalMemoSource {
  memo?: string | null;
  memoKey?: string | null;
  memoParams?: Record<string, string> | null;
}

/** A piece of rendered memo text: `user` is true for text a person typed (party name, free text). */
export interface JournalTextPart {
  text: string;
  user: boolean;
}

// Placeholders that carry text a person typed (party / vendor / customer name, reason, free text).
// Document numbers, methods and counts are generated and stay checkable in the Arabic gate.
const USER_PARAMS = new Set(["party", "text", "reason"]);
const MARK_START = "\uE000";
const MARK_END = "\uE001";

/** Wraps the user-typed values of a template fill in private-use markers (split by `toParts`). */
function markUserValues(values: Record<string, string>): Record<string, string> {
  const out = { ...values };
  for (const name of USER_PARAMS) {
    if (out[name]) out[name] = `${MARK_START}${out[name]}${MARK_END}`;
  }
  return out;
}

function toParts(marked: string): JournalTextPart[] {
  const parts: JournalTextPart[] = [];
  let user = false;
  for (const piece of marked.split(/([\uE000\uE001])/)) {
    if (piece === MARK_START) user = true;
    else if (piece === MARK_END) user = false;
    else if (piece) parts.push({ text: piece, user });
  }
  return parts;
}

const joinParts = (parts: JournalTextPart[]) => parts.map((p) => p.text).join("");

function memoParts(
  t: Translations,
  memo: string | null | undefined,
  locale: string,
  source?: JournalMemoSource | null
): JournalTextPart[] {
  const parts = renderMemoParts(t, memo, locale, source);
  // A text-only template ("{ref}") hands the person's own text back unchanged: all of it is theirs.
  return joinParts(parts) === (memo ?? "") ? ownText(memo) : parts;
}

const ownText = (memo: string | null | undefined): JournalTextPart[] =>
  memo ? [{ text: memo, user: true }] : [];

function renderMemoParts(
  t: Translations,
  memo: string | null | undefined,
  locale: string,
  source?: JournalMemoSource | null
): JournalTextPart[] {
  const text = memo ?? "";
  if (!text) return [];
  // Text that is not a generated shape (or any English text) is the person's own.
  const own: JournalTextPart[] = [{ text, user: true }];
  if (locale !== "ar") return own;
  // Render from the stored key when the shown text is the entry's own memo (a line description
  // that differs from the memo goes through the pattern matcher below).
  if (source?.memoKey && isJournalMemoKey(source.memoKey) && (source.memo ?? text) === text) {
    const template = catalogText(t, journalMemoCatalogKey(source.memoKey));
    if (template) {
      return toParts(
        formatMessage(
          template,
          markUserValues(localizeValues(t, { ...(source.memoParams ?? {}) })),
          t
        )
      );
    }
  }
  for (const shape of ALL_SHAPES) {
    const match = text.match(shape.pattern);
    const template = catalogText(t, shape.key);
    if (!match || !template) continue;
    const values: Record<string, string> = {};
    shape.params.forEach((name, i) => {
      values[name] = (match[i + 1] ?? "").trim();
    });
    return toParts(formatMessage(template, markUserValues(localizeValues(t, values)), t));
  }
  return own;
}

export function localizeJournalMemo(
  t: Translations,
  memo: string | null | undefined,
  locale: string,
  source?: JournalMemoSource | null
): string {
  const text = memo ?? "";
  if (locale !== "ar" || !text) return text;
  return joinParts(memoParts(t, memo, locale, source));
}

/**
 * The memo as parts, so a screen can mark only the person-typed parts `translate="no"`: a
 * generated Arabic prefix stays checkable by the Arabic runtime gate, a typed name does not.
 */
export function localizeJournalMemoParts(
  t: Translations,
  memo: string | null | undefined,
  locale: string,
  source?: JournalMemoSource | null
): JournalTextPart[] {
  return memoParts(t, memo, locale, source);
}

/** A journal line as the API returns it: its text plus the stored key + params (migration 0132). */
export interface JournalLineSource {
  description?: string | null;
  lineKey?: string | null;
  lineParams?: Record<string, string> | null;
}

/**
 * The text of a journal line in the user's language. Order: the stored line key; then, for a line
 * whose text is the entry's own memo, the entry key; then the pattern matcher over the English
 * text (rows posted before the keys existed); a person's own text is returned unchanged.
 */
export function localizeJournalLine(
  t: Translations,
  locale: string,
  line: JournalLineSource,
  entry?: JournalMemoSource | null
): string {
  const text = line.description ?? "";
  if (locale !== "ar") return text;
  return joinParts(localizeJournalLineParts(t, locale, line, entry));
}

/** `localizeJournalLine` as parts (see `localizeJournalMemoParts`). */
export function localizeJournalLineParts(
  t: Translations,
  locale: string,
  line: JournalLineSource,
  entry?: JournalMemoSource | null
): JournalTextPart[] {
  const text = line.description ?? "";
  if (locale !== "ar") return text ? [{ text, user: true }] : [];
  if (line.lineKey && isJournalLineKey(line.lineKey)) {
    const template = catalogText(t, journalLineCatalogKey(line.lineKey));
    if (template) {
      return toParts(
        formatMessage(
          template,
          markUserValues(localizeValues(t, { ...(line.lineParams ?? {}) })),
          t
        )
      );
    }
  }
  return memoParts(t, text, locale, entry ?? null);
}
