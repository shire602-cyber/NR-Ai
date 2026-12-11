// Optional PII masking before text leaves the server for an external model
// provider (R17-26). On by default: AI_REDACT_PII=false is the only way to turn it off (the unit
// test runner, NODE_ENV=test, defaults to off unless AI_REDACT_PII=true). Masks UAE TRNs, IBANs, email
// addresses, phone numbers and any explicitly supplied names (customers, contacts).
// Masking is reversible within one request through the returned `restore` function.

const TRN_RE = /\b100[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b|\b\d{15}\b/g;
const IBAN_RE = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Phone-like digit runs. A candidate is left visible only when the whole run is made of
// whitespace-separated dates (2026-03-31, 31-03-2026, 31.03.2026) and plain decimal amounts
// (1234567.89); anything else is masked, so this never masks less than a bare digit-run match.
const PHONE_RE = /(?<![\w.])\+?\d[\d\s().-]{8,16}\d(?![\w.])/g;
const DATE_OR_AMOUNT_TOKEN_RE =
  /^(?:(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])[.-](?:0?[1-9]|1[0-2])[.-](?:19|20)\d{2}|(?:0|[1-9]\d{0,8})\.\d{1,2})$/;

type Range = [number, number];

// The pattern caps a run at 18 characters, so a long run of dates ends mid-token ("2026-03-31
// 2026-04"); judge the match together with the rest of its last token.
function isDateOrAmountRun(match: string, text: string, end: number): boolean {
  let tail = end;
  while (tail < text.length && !/\s/.test(text[tail])) tail++;
  const tokens = (match + text.slice(end, tail)).trim().split(/\s+/);
  return tokens.length > 0 && tokens.every((t) => DATE_OR_AMOUNT_TOKEN_RE.test(t));
}

// Ranges the T-301 algorithm masks: every match that is not a pure date/amount run.
function baseRanges(text: string): Range[] {
  const out: Range[] = [];
  for (const m of text.matchAll(PHONE_RE)) {
    const s = m.index ?? 0;
    if (!isDateOrAmountRun(m[0], text, s + m[0].length)) out.push([s, s + m[0].length]);
  }
  return out;
}

const ORPHAN_CAP = 12;

// A capped match can end inside a phone ("050 123 4567 055" of "... 765 4321"); absorb the short
// digit groups that follow so no tail stays visible. Groups that could be a phone themselves, and
// pure dates/amounts, are left to the main scan.
function orphanTailEnd(text: string, from: number, sticky: RegExp): number {
  let end = from;
  for (;;) {
    // Separator: any whitespace (NBSP included, as in PHONE_RE) and stray ")", "(" or "-".
    const rest = text.slice(end);
    let m = /^[\s()-]+(\+?\(?\d+(?:[.-]\d+)*\)?)(?![\w.])/.exec(rest);
    // A group glued to the next phone ("4321-00971501234567") is too long: take its first chunk.
    if (m && end + m[0].length - from > ORPHAN_CAP) {
      m = /^[\s()-]+(\+?\(?\d+\)?)(?![\w.])/.exec(rest);
    }
    if (!m || DATE_OR_AMOUNT_TOKEN_RE.test(m[1]) || end + m[0].length - from > ORPHAN_CAP) break;
    sticky.lastIndex = end + m[0].length - m[1].length;
    if (sticky.test(text)) break;
    end += m[0].length;
  }
  return end;
}

// Ranges the new scan masks. A run of only dates/amounts stays; in a mixed run the leading
// date/amount tokens stay and the phone is re-matched from its own first token, so the capped
// match cannot leave its tail behind. If that re-match fails the whole original match is masked.
function phoneRanges(text: string): Range[] {
  const re = new RegExp(PHONE_RE.source, "g");
  const sticky = new RegExp(PHONE_RE.source, "y");
  const out: Range[] = [];
  const mask = (s: number, e: number) => {
    const end = orphanTailEnd(text, e, sticky);
    out.push([s, end]);
    re.lastIndex = end;
  };
  let mt: RegExpExecArray | null;
  while ((mt = re.exec(text)) !== null) {
    const start = mt.index;
    const end = start + mt[0].length;
    let tail = end;
    while (tail < text.length && !/\s/.test(text[tail])) tail++;
    let phoneAt = -1; // offset of the first token that is not a date or amount
    for (const t of text.slice(start, tail).matchAll(/\S+/g)) {
      if (!DATE_OR_AMOUNT_TOKEN_RE.test(t[0])) {
        phoneAt = start + (t.index ?? 0);
        break;
      }
    }
    if (phoneAt < 0) {
      re.lastIndex = tail; // only dates/amounts: keep, resume after the whole last token
    } else if (phoneAt === start) {
      mask(start, end);
    } else {
      // Start at the token's first digit (and its "+") so "(04) 123 4567" is found too.
      let p = phoneAt + Math.max(0, text.slice(phoneAt).search(/\d/));
      if (text[p - 1] === "+") p--;
      sticky.lastIndex = p;
      if (sticky.test(text)) re.lastIndex = p;
      else mask(start, end);
    }
  }
  return out;
}

// Final masked ranges: the new ranges, plus whatever the T-301 algorithm masked except whole
// pure date/amount tokens that the new scan leaves visible. Every base-masked character is
// therefore masked, unless it belongs to such a token.
function maskedRanges(text: string): Range[] {
  const fresh = phoneRanges(text);
  const keep: Range[] = [];
  for (const t of text.matchAll(/\S+/g)) {
    const s = t.index ?? 0;
    const e = s + t[0].length;
    if (DATE_OR_AMOUNT_TOKEN_RE.test(t[0]) && !fresh.some(([a, b]) => a < e && s < b)) {
      keep.push([s, e]);
    }
  }
  const all: Range[] = [...fresh];
  // Whitespace left between a kept token and a masked remainder carries no digits; leave it visible.
  const pushTrimmed = (s: number, e: number) => {
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) all.push([s, e]);
  };
  for (const [bs, be] of baseRanges(text)) {
    let pos = bs;
    for (const [ks, ke] of keep) {
      if (ke <= pos || ks >= be) continue;
      if (ks > pos) pushTrimmed(pos, ks);
      pos = Math.max(pos, ke);
    }
    if (pos < be) pushTrimmed(pos, be);
  }
  all.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Range[] = [];
  for (const r of all) {
    const prev = merged[merged.length - 1];
    if (prev && r[0] <= prev[1]) prev[1] = Math.max(prev[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

function redactPhones(text: string, mask: (value: string) => string): string {
  let out = "";
  let last = 0;
  for (const [s, e] of maskedRanges(text)) {
    out += text.slice(last, s) + mask(text.slice(s, e));
    last = e;
  }
  return out + text.slice(last);
}

export function isRedactionEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const flag = env.AI_REDACT_PII?.trim().toLowerCase();
  if (flag === "false") return false;
  if (flag === "true") return true;
  // Unset (or unrecognised): masking is ON everywhere except the unit-test runner, which opts in
  // explicitly so provider-payload assertions stay deterministic.
  return env.NODE_ENV !== "test";
}

/** True only when masking was explicitly switched off (AI_REDACT_PII=false). */
export function isRedactionExplicitlyDisabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.AI_REDACT_PII?.trim().toLowerCase() === "false";
}

export interface Redactor {
  redact(text: string): string;
  restore(text: string): string;
  /** Number of values masked so far. */
  readonly count: number;
}

const PLACEHOLDER_RE = /\[(?:NAME|EMAIL|IBAN|TRN|PHONE)_\d+\]/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FULL_PLACEHOLDER_RE = /^\[(?:NAME|EMAIL|IBAN|TRN|PHONE)_\d+\]$/;
const W = String.raw`\p{L}\p{N}\p{M}`;
const DIACRITICS = String.raw`\u064B-\u0652\u0670\u0640`;
const DIACRITIC_RE = new RegExp(`[${DIACRITICS}]`, "gu");
const ARABIC_LETTER_RE = /[\u0621-\u064A]/;

/** Name as a regex source: tokens joined by \s+, optional Arabic diacritics/tatweel between letters. */
function nameBody(name: string): string {
  const tokens = name.replace(DIACRITIC_RE, "").split(/\s+/).filter(Boolean);
  return tokens
    .map((t) =>
      [...t]
        .map((ch) => escapeRegExp(ch) + (ARABIC_LETTER_RE.test(ch) ? `[${DIACRITICS}]*` : ""))
        .join("")
    )
    .join(String.raw`\s+`);
}

/**
 * One alternation, longest name first, matched whole-word in a single pass. Unicode letters,
 * digits and marks are word characters, except that an attached Arabic proclitic (و ف ب ل ك)
 * may precede a name that starts with an Arabic letter, and "ل" + "ال..." contracts to "لل...".
 */
function buildNameRegex(raw: string[]): RegExp | null {
  const names = [...new Set(raw.map((n) => n.trim()).filter((n) => n.length >= 3))].sort(
    (a, b) => b.length - a.length
  );
  if (names.length === 0) return null;
  const plainLeft = String.raw`(?<![${W}])`;
  const prefixLeft = String.raw`(?:(?<![${W}])|(?<=(?<![${W}])(?:[وف][بلك]?|[بلك])))`;
  const alts: string[] = [];
  for (const n of names) {
    const arabicStart = ARABIC_LETTER_RE.test(n.replace(DIACRITIC_RE, "")[0] ?? "");
    alts.push((arabicStart ? prefixLeft : plainLeft) + nameBody(n));
    const bare = n.replace(DIACRITIC_RE, "");
    if (bare.startsWith("ال") && bare.length > 3) {
      alts.push(String.raw`(?<=(?<![${W}])ل)` + nameBody(bare.slice(1)));
    }
  }
  return new RegExp(
    String.raw`\[(?:NAME|EMAIL|IBAN|TRN|PHONE)_\d+\]|(?:${alts.join("|")})(?![${W}])`,
    "giu"
  );
}

export function createRedactor(opts: { names?: string[] } = {}): Redactor {
  const forward = new Map<string, string>();
  const backward = new Map<string, string>();
  const counters: Record<string, number> = {};

  const token = (kind: string, value: string): string => {
    const key = `${kind}:${value}`;
    const existing = forward.get(key);
    if (existing) return existing;
    counters[kind] = (counters[kind] ?? 0) + 1;
    const placeholder = `[${kind}_${counters[kind]}]`;
    forward.set(key, placeholder);
    backward.set(placeholder, value);
    return placeholder;
  };

  const nameRe = buildNameRegex(opts.names ?? []);

  return {
    redact(text: string): string {
      if (!text) return text;
      let out = text;
      // Structural values first so a name inside an email or IBAN cannot split it; names last.
      out = out.replace(EMAIL_RE, (m) => token("EMAIL", m));
      out = out.replace(IBAN_RE, (m) => token("IBAN", m));
      out = out.replace(TRN_RE, (m) => token("TRN", m));
      out = redactPhones(out, (m) => token("PHONE", m));
      // Keyed on the exact matched text so restore is byte-exact ("valid" never becomes "vAlid").
      if (nameRe) {
        out = out.replace(nameRe, (m: string, ...rest: unknown[]) => {
          const offset = rest[rest.length - 2] as number;
          const whole = rest[rest.length - 1] as string;
          // A placeholder already written is returned unchanged.
          if (FULL_PLACEHOLDER_RE.test(m)) return m;
          // A quoted JSON key ("name": ...) stays readable; values are still masked.
          if (/^"\s*:/.test(whole.slice(offset + m.length, offset + m.length + 40))) return m;
          return token("NAME", m);
        });
      }
      return out;
    },
    restore(text: string): string {
      // Single pass: a restored value is never scanned again for placeholders.
      return text.replace(PLACEHOLDER_RE, (ph) => backward.get(ph) ?? ph);
    },
    get count() {
      return forward.size;
    },
  };
}

/** Restore every string inside a value (objects and arrays recursively); other types pass through. */
export function restoreDeep<T>(value: T, redactor: Pick<Redactor, "restore">): T {
  if (typeof value === "string") return redactor.restore(value) as T;
  if (Array.isArray(value)) return value.map((v) => restoreDeep(v, redactor)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = restoreDeep(v, redactor);
    }
    return out as T;
  }
  return value;
}

/**
 * Length of the tail of `text` that could be the start of a placeholder such as `[NAME_1]`
 * (an unclosed `[` followed only by placeholder characters). 0 when nothing needs holding back.
 */
export function placeholderTailLength(text: string): number {
  const idx = text.lastIndexOf("[");
  if (idx < 0) return 0;
  const tail = text.slice(idx);
  // Longest real placeholder is "[PHONE_1234]" (12 chars); cap so stray text is never held long.
  return tail.length <= 16 && /^\[[A-Z]*(?:_\d*)?$/.test(tail) ? tail.length : 0;
}

function isTextPart(part: unknown): part is { type: "text"; text: string } {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { type?: unknown }).type === "text" &&
    typeof (part as { text?: unknown }).text === "string"
  );
}

/**
 * Redact chat messages: plain-string and text-part `content`, plus the arguments of assistant
 * `tool_calls` / `function_call` (a replayed tool call can carry names and numbers too).
 */
export function redactMessages<T extends { content?: unknown }>(
  messages: T[],
  redactor: Redactor
): T[] {
  return messages.map((m) => {
    let out: Record<string, unknown> = m as Record<string, unknown>;
    const set = (patch: Record<string, unknown>) => {
      out = { ...out, ...patch };
    };
    if (typeof m.content === "string") set({ content: redactor.redact(m.content) });
    else if (Array.isArray(m.content)) {
      set({
        content: m.content.map((part: unknown) =>
          isTextPart(part) ? { ...part, text: redactor.redact(part.text) } : part
        ),
      });
    }
    const toolCalls = out.tool_calls;
    if (Array.isArray(toolCalls)) {
      set({
        tool_calls: toolCalls.map((call: unknown) => {
          const fn = (call as { function?: { arguments?: unknown } } | null)?.function;
          return fn && typeof fn.arguments === "string"
            ? { ...(call as object), function: { ...fn, arguments: redactor.redact(fn.arguments) } }
            : call;
        }),
      });
    }
    const fc = out.function_call as { arguments?: unknown } | null | undefined;
    if (fc && typeof fc.arguments === "string") {
      set({ function_call: { ...fc, arguments: redactor.redact(fc.arguments) } });
    }
    return out as T;
  });
}

function collectText(messages: unknown[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const msg = m as Record<string, unknown>;
    if (typeof msg.content === "string") parts.push(msg.content);
    else if (Array.isArray(msg.content)) {
      for (const p of msg.content) if (isTextPart(p)) parts.push(p.text);
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const c of msg.tool_calls) {
        const a = (c as { function?: { arguments?: unknown } } | null)?.function?.arguments;
        if (typeof a === "string") parts.push(a);
      }
    }
    const fa = (msg.function_call as { arguments?: unknown } | null | undefined)?.arguments;
    if (typeof fa === "string") parts.push(fa);
  }
  return parts.join("\n");
}

function normalizeForMatch(t: string): string {
  return t.toLowerCase().replace(DIACRITIC_RE, "").replace(/\s+/g, " ");
}

/**
 * Keep only the names that occur in the text that will be sent (case-insensitive substring: a
 * superset of what the whole-word redactor can match), so a company with many thousands of
 * customers and vendors needs no cap and the redactor's pattern stays small.
 */
export function namesPresentInMessages(names: string[], messages: unknown[]): string[] {
  const hay = normalizeForMatch(collectText(messages));
  if (!hay) return [];
  return names.filter((n) => {
    const k = normalizeForMatch(n.trim());
    if (!k) return false;
    if (hay.includes(k)) return true;
    // "للنور" for the name "النور": the contracted form drops the alef.
    return k.startsWith("ال") && hay.includes(k.slice(1));
  });
}
