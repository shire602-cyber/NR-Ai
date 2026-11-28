// C1 pure normalisation and dedupe classification. No I/O: unit tested directly.
//
// Identity is a legal entity, never an email. Strong keys (exact licence id within a jurisdiction,
// TRN, normalised legal name within a jurisdiction) auto-merge. Everything weaker (name only, fuzzy
// name, or a name match whose strong keys disagree) is queued for a reviewer and never merged.

import { createHash } from "node:crypto";

const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";
const EXT_ARABIC_INDIC = "۰۱۲۳۴۵۶۷۸۹";

function asciiDigits(s: string): string {
  return s
    .replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(EXT_ARABIC_INDIC.indexOf(d)));
}

/** Legal-form words dropped from names so "Acme Trading LLC" matches "ACME Trading L.L.C.". */
const LEGAL_FORM_TOKENS = new Set([
  "llc",
  "fzco",
  "fze",
  "fzc",
  "fzllc",
  "ltd",
  "limited",
  "inc",
  "corp",
  "co",
  "company",
  "est",
  "establishment",
  "pjsc",
  "psc",
  "pllc",
  "ذمم",
  "شذمم",
  "مؤسسه",
  "شركه",
  "المحدوده",
  "ش",
]);

/** Arabic text folded to a canonical letter form (alef, ya, ta marbuta; no marks or tatweel). */
function foldArabic(s: string): string {
  return s
    .replace(/[ً-ْٰـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");
}

export function normalizeLegalName(input: string | null | undefined): string {
  if (!input) return "";
  const folded = foldArabic(asciiDigits(input.normalize("NFKC")).toLowerCase())
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s]/gu, "");
  const tokens = folded.split(/\s+/).filter(Boolean);
  // Dotted forms like "L.L.C." collapse to "llc" above because punctuation is removed per char;
  // "l l c" spelled with spaces is rejoined when three single letters appear in a row at the end.
  const joined = rejoinSingleLetters(tokens);
  const kept = joined.filter((t) => !LEGAL_FORM_TOKENS.has(t));
  return (kept.length > 0 ? kept : joined).join(" ").trim();
}

function rejoinSingleLetters(tokens: string[]): string[] {
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length >= 2) out.push(run.join(""));
    else out.push(...run);
    run = [];
  };
  for (const t of tokens) {
    if (t.length === 1 && /\p{L}/u.test(t)) run.push(t);
    else {
      flush();
      out.push(t);
    }
  }
  flush();
  return out;
}

const JURISDICTION_ALIASES: Record<string, string> = {
  dxb: "dubai",
  دبي: "dubai",
  "dubai mainland": "dubai",
  "dubai ded": "dubai",
  "dubai economy": "dubai",
  auh: "abu dhabi",
  abudhabi: "abu dhabi",
  ابوظبي: "abu dhabi",
  "ابو ظبي": "abu dhabi",
  shj: "sharjah",
  الشارقه: "sharjah",
  الشارقة: "sharjah",
  rak: "ras al khaimah",
  "رأس الخيمة": "ras al khaimah",
  "راس الخيمه": "ras al khaimah",
  عجمان: "ajman",
  الفجيره: "fujairah",
  "ام القيوين": "umm al quwain",
  uae: "uae",
  الامارات: "uae",
};

export function normalizeJurisdiction(input: string | null | undefined): string | null {
  if (!input) return null;
  const s = foldArabic(input.normalize("NFKC").toLowerCase())
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return null;
  return JURISDICTION_ALIASES[s] ?? s;
}

/** Licence ids compare as upper-case alphanumerics ("CN-123 4567" == "cn1234567"). */
export function normalizeLicenceId(input: string | null | undefined): string | null {
  if (!input) return null;
  const s = asciiDigits(input.normalize("NFKC"))
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  return s.length >= 3 ? s : null;
}

/** UAE TRN: 15 digits. Returns null when absent; "invalid" when present but malformed. */
export function normalizeTrn(input: string | null | undefined): string | null | "invalid" {
  if (input === null || input === undefined) return null;
  const digits = asciiDigits(input.normalize("NFKC")).replace(/[\s-]/g, "");
  if (digits === "") return null;
  return /^\d{15}$/.test(digits) ? digits : "invalid";
}

export function normalizeEmail(input: string | null | undefined): string | null {
  const s = input?.trim().toLowerCase();
  return s ? s : null;
}

export function normalizePhone(input: string | null | undefined): string | null {
  if (!input) return null;
  let s = asciiDigits(input.normalize("NFKC")).replace(/[^\d+]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  if (/^0\d{8,9}$/.test(s)) s = `+971${s.slice(1)}`; // UAE national format
  return /^\+?\d{7,15}$/.test(s) ? (s.startsWith("+") ? s : `+${s}`) : null;
}

// ─── Matching ─────────────────────────────────────────────────────────────────

export interface MatchKeys {
  legalNameNormalized: string;
  jurisdictionNormalized: string | null;
  licenceIdNormalized: string | null;
  trn: string | null;
}
export interface MatchCandidate extends MatchKeys {
  id: string;
}

export type ReviewKind = "name_only" | "fuzzy" | "strong_key_conflict" | "key_mismatch";

export interface ReviewCandidate {
  id: string;
  kind: ReviewKind;
  /** 0-100 */
  score: number;
}

export interface MatchResult {
  /**
   * Candidates that match on an exact strong key and agree with every other strong key. More than
   * one entry is ambiguous: the caller attaches to the earliest and queues strong_key_conflict.
   */
  strong: Array<{ id: string; key: "licence" | "trn" | "name_jurisdiction" }>;
  /** Weak or ambiguous candidates: queued for review, never merged. */
  review: ReviewCandidate[];
}

function tokenSet(s: string): Set<string> {
  return new Set(s.split(/\s+/).filter(Boolean));
}

function bigrams(s: string): string[] {
  const t = s.replace(/\s+/g, " ");
  const out: string[] = [];
  for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
  return out;
}

/** Similarity 0..1 of two normalised names: the larger of token Jaccard and bigram Dice. */
export function nameSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const jaccard = inter / (ta.size + tb.size - inter);
  const ba = bigrams(a);
  const bb = bigrams(b);
  const counts = new Map<string, number>();
  for (const g of bb) counts.set(g, (counts.get(g) ?? 0) + 1);
  let shared = 0;
  for (const g of ba) {
    const n = counts.get(g) ?? 0;
    if (n > 0) {
      shared++;
      counts.set(g, n - 1);
    }
  }
  const dice = ba.length + bb.length === 0 ? 0 : (2 * shared) / (ba.length + bb.length);
  return Math.max(jaccard, dice);
}

export const FUZZY_REVIEW_THRESHOLD = 0.8;

/**
 * Classify an incoming record against existing live prospects.
 *
 * - licence: same jurisdiction + same licence id (both present) is strong.
 * - trn: same 15-digit TRN is strong.
 * - name + jurisdiction: identical normalised name in the same (known) jurisdiction is strong.
 * - A strong hit whose other strong keys contradict (different licence or TRN) is `key_mismatch`.
 * - Same normalised name but jurisdiction missing or different: `name_only` review.
 * - Similar name (>= 0.8) otherwise: `fuzzy` review.
 */
export function classifyMatch(incoming: MatchKeys, existing: MatchCandidate[]): MatchResult {
  const strong = new Map<string, { id: string; key: "licence" | "trn" | "name_jurisdiction" }>();
  const review = new Map<string, ReviewCandidate>();
  const addReview = (c: ReviewCandidate) => {
    const prev = review.get(c.id);
    if (!prev || c.score > prev.score) review.set(c.id, c);
  };

  for (const e of existing) {
    const licenceHit =
      !!incoming.licenceIdNormalized &&
      incoming.licenceIdNormalized === e.licenceIdNormalized &&
      !!incoming.jurisdictionNormalized &&
      incoming.jurisdictionNormalized === e.jurisdictionNormalized;
    const trnHit = !!incoming.trn && incoming.trn === e.trn;
    const sameName =
      !!incoming.legalNameNormalized && incoming.legalNameNormalized === e.legalNameNormalized;
    const nameJurisdictionHit =
      sameName &&
      !!incoming.jurisdictionNormalized &&
      incoming.jurisdictionNormalized === e.jurisdictionNormalized;

    const licenceContradicts =
      !!incoming.licenceIdNormalized &&
      !!e.licenceIdNormalized &&
      incoming.jurisdictionNormalized === e.jurisdictionNormalized &&
      incoming.licenceIdNormalized !== e.licenceIdNormalized;
    const trnContradicts = !!incoming.trn && !!e.trn && incoming.trn !== e.trn;

    if (licenceHit || trnHit) {
      const key = licenceHit ? "licence" : "trn";
      // A licence match that carries a different TRN (or vice versa) is not safe to merge.
      if ((licenceHit && trnContradicts) || (trnHit && licenceContradicts)) {
        addReview({ id: e.id, kind: "key_mismatch", score: 90 });
      } else {
        strong.set(e.id, { id: e.id, key });
      }
      continue;
    }
    if (nameJurisdictionHit) {
      if (licenceContradicts || trnContradicts)
        addReview({ id: e.id, kind: "key_mismatch", score: 85 });
      else strong.set(e.id, { id: e.id, key: "name_jurisdiction" });
      continue;
    }
    if (sameName) {
      addReview({ id: e.id, kind: "name_only", score: 100 });
      continue;
    }
    // Different jurisdictions (both known) with merely similar names are different companies.
    const jurisdictionsDiffer =
      !!incoming.jurisdictionNormalized &&
      !!e.jurisdictionNormalized &&
      incoming.jurisdictionNormalized !== e.jurisdictionNormalized;
    if (jurisdictionsDiffer) continue;
    const sim = nameSimilarity(incoming.legalNameNormalized, e.legalNameNormalized);
    if (sim >= FUZZY_REVIEW_THRESHOLD) {
      addReview({ id: e.id, kind: "fuzzy", score: Math.round(sim * 100) });
    }
  }

  const strongList = [...strong.values()];
  // Several distinct prospects hit by strong keys: ambiguous, so a reviewer decides.
  if (strongList.length > 1) {
    for (const s of strongList) addReview({ id: s.id, kind: "strong_key_conflict", score: 95 });
  }
  // A strong hit makes the weaker review hits on that same prospect moot.
  for (const s of strongList) if (strongList.length === 1) review.delete(s.id);

  return {
    strong: strongList,
    review: [...review.values()].sort((a, b) => b.score - a.score),
  };
}

/** Stable unordered pair for the review queue unique index. */
export function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** SHA-256 hex of a canonical JSON payload (keys sorted, undefined dropped). */
export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const obj = v as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

/** Manual stages are ordered; used to pick the further-along stage when two prospects merge. */
export const STAGE_ORDER = [
  "new",
  "qualified",
  "demo_held",
  "scoped",
  "accepted",
  "payment_cleared",
  "activated",
] as const;

export function furtherStage(a: string, b: string): string {
  const ia = STAGE_ORDER.indexOf(a as (typeof STAGE_ORDER)[number]);
  const ib = STAGE_ORDER.indexOf(b as (typeof STAGE_ORDER)[number]);
  if (ia < 0 && ib < 0) return a; // both lost
  if (ia < 0) return b; // lost loses to any live stage
  if (ib < 0) return a;
  return ia >= ib ? a : b;
}

/** Capped exponential backoff for failed sync events: 60s, 120s, ... capped at one hour. */
export const SYNC_MAX_ATTEMPTS = 5;
export function backoffSeconds(attempts: number): number {
  return Math.min(60 * 2 ** Math.max(0, attempts - 1), 3600);
}
