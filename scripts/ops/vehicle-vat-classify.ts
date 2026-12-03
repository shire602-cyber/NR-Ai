// Pure classification for scripts/ops/vehicle-vat-audit.ts (T-352). No imports, no I/O, so it can
// be unit-tested without a database.
//
// Until T-347 (PR #663) the built-in input-VAT rule blocked recovery for any category or account
// whose name looked like a motor vehicle ("Motor Vehicles", account 1250, "motor car", "private
// car"). T-347 narrowed it to vehicles described as available for personal/private use. A
// document is "wrongly blocked" when the OLD rule matched it and the NEW rule does not.
//
// TODO(T-352): once #663 is merged, replace OLD/NEW copies below by importing the real rule from
// server/tax/vat-recovery.ts (isPersonalUseVehicle). The NEW logic here is copied verbatim from
// origin/agent/T-347-vehicle-vat-block:server/tax/vat-recovery.ts. The OLD logic is the previous
// builtInMatch on the integration branch.

export interface ComponentText {
  category?: string | null;
  accountId?: string | null;
  accountCode?: string | null;
  accountName?: string | null;
}

export interface CompanyRuleKey {
  matchType: "category" | "account_code" | "account_id";
  matchValue: string;
}

const norm = (s: string | null | undefined) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9؀-ۿ]+/g, " ")
    .trim();

type BuiltIn = "entertainment" | "vehicle" | null;

const isEntertainment = (t: string) => /\bentertain/.test(t) || /ضياف|ترفيه/.test(t);

// ---- OLD rule (before T-347) ----
const OLD_VEHICLE = /(motor|personal|private)\s*(vehicle|car)|vehicle.*personal|car.*personal/;
function oldBuiltIn(text: string): BuiltIn {
  const t = norm(text);
  if (!t) return null;
  if (isEntertainment(t)) return "entertainment";
  return OLD_VEHICLE.test(t) ? "vehicle" : null;
}

// ---- NEW rule (T-347) ----
const NOT_VEHICLE_TAIL = String.raw`(?!\s+(?:park|parking|hire|rental))`;
const PERSONAL_VEHICLE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    String.raw`\b(?:personal|private)\s+(?:use\s+)?(?:motor\s+)?(?:vehicles?|cars?)\b${NOT_VEHICLE_TAIL}`
  ),
  new RegExp(
    String.raw`\b(?:vehicles?|cars?)\b${NOT_VEHICLE_TAIL}(?:\s+\w+){0,2}\s+(?:for\s+)?(?:personal|private)\s+use\b`
  ),
  /\b(?:vehicles?|cars?)\s+personal$/,
  /\bpersonal\s+use\s+of\s+(?:the\s+)?(?:company\s+)?(?:car|vehicle)s?\b/,
];
export function isPersonalUseVehicleText(t: string): boolean {
  if (/\bnot\s+for\b/.test(t)) return false;
  return PERSONAL_VEHICLE_PATTERNS.some((re) => re.test(t));
}
function newBuiltIn(text: string): BuiltIn {
  const t = norm(text);
  if (!t) return null;
  if (isEntertainment(t)) return "entertainment";
  return isPersonalUseVehicleText(t) ? "vehicle" : null;
}

/** Category is consulted first, then the account name (same order as resolveRecovery). */
const effective = (fn: (s: string) => BuiltIn, c: ComponentText): BuiltIn =>
  fn(c.category ?? "") ?? fn(c.accountName ?? "");

/** An explicit company rule on the account id, code or category replaces the built-in rules. */
export function companyRuleCovers(c: ComponentText, rules: readonly CompanyRuleKey[]): boolean {
  const has = (t: CompanyRuleKey["matchType"], v: string | null | undefined) =>
    !!v && rules.some((r) => r.matchType === t && norm(r.matchValue) === norm(v));
  return (
    has("account_id", c.accountId) ||
    has("account_code", c.accountCode) ||
    has("category", c.category)
  );
}

export interface VehicleClassification {
  oldMatched: boolean;
  newMatched: boolean;
  /** Old built-in rule blocked it, the new one does not, and no company rule governs it. */
  wronglyBlocked: boolean;
}

/** Classify one purchase component (a bill line with its bill category, or a receipt line). */
export function classifyVehicleBlock(
  component: ComponentText,
  companyRules: readonly CompanyRuleKey[] = []
): VehicleClassification {
  const oldMatched = effective(oldBuiltIn, component) === "vehicle";
  const newMatched = effective(newBuiltIn, component) === "vehicle";
  const governed = companyRuleCovers(component, companyRules);
  return { oldMatched, newMatched, wronglyBlocked: oldMatched && !newMatched && !governed };
}

/**
 * True when some rule explains a reduced recovery on this component: an old or new built-in match
 * (vehicle or entertainment) or an explicit company rule. A bill below full recovery where no
 * component is explained is reported as unclassifiable instead of being skipped.
 */
export function explainsBlock(
  component: ComponentText,
  companyRules: readonly CompanyRuleKey[] = []
): boolean {
  return (
    effective(oldBuiltIn, component) !== null ||
    effective(newBuiltIn, component) !== null ||
    companyRuleCovers(component, companyRules)
  );
}
