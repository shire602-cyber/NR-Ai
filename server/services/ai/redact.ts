// Optional PII masking before text leaves the server for an external model
// provider (R17-26). Controlled by AI_REDACT_PII=true. Masks UAE TRNs, IBANs, email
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

// The pattern caps a run at 18 characters, so a long run of dates ends mid-token ("2026-03-31
// 2026-04") and a spaced phone after a date or amount shares one match with it ("2026-03-31
// 050 123"). Walk the matches, judging each together with the rest of its last token: a run of
// only dates/amounts stays; a mixed run keeps its leading date/amount tokens and the phone is
// re-matched from its own first token, so no digit of the phone is left behind. The masked set
// never shrinks compared with masking every match.
function redactPhones(text: string, mask: (value: string) => string): string {
  const re = new RegExp(PHONE_RE.source, "g");
  const sticky = new RegExp(PHONE_RE.source, "y");
  let out = "";
  let last = 0;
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
      continue;
    }
    if (phoneAt === start) {
      out += text.slice(last, start) + mask(mt[0]);
      last = end;
      continue;
    }
    out += text.slice(last, phoneAt);
    last = phoneAt;
    sticky.lastIndex = phoneAt;
    if (sticky.test(text)) {
      re.lastIndex = phoneAt; // re-match the phone from its own first token
    } else {
      out += mask(text.slice(phoneAt, end));
      last = end;
    }
  }
  return out + text.slice(last);
}

export function isRedactionEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_REDACT_PII === "true";
}

export interface Redactor {
  redact(text: string): string;
  restore(text: string): string;
  /** Number of values masked so far. */
  readonly count: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

  const names = (opts.names ?? [])
    .map((n) => n.trim())
    .filter((n) => n.length >= 3)
    .sort((a, b) => b.length - a.length);

  return {
    redact(text: string): string {
      if (!text) return text;
      let out = text;
      for (const name of names) {
        out = out.replace(new RegExp(escapeRegExp(name), "gi"), () => token("NAME", name));
      }
      out = out.replace(EMAIL_RE, (m) => token("EMAIL", m));
      out = out.replace(IBAN_RE, (m) => token("IBAN", m));
      out = out.replace(TRN_RE, (m) => token("TRN", m));
      out = redactPhones(out, (m) => token("PHONE", m));
      return out;
    },
    restore(text: string): string {
      let out = text;
      for (const [placeholder, value] of backward) out = out.split(placeholder).join(value);
      return out;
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

/** Redact string `content` of chat messages (plain-string and text-part content). */
export function redactMessages<T extends { content?: unknown }>(
  messages: T[],
  redactor: Redactor
): T[] {
  return messages.map((m) => {
    if (typeof m.content === "string") return { ...m, content: redactor.redact(m.content) };
    if (Array.isArray(m.content)) {
      return {
        ...m,
        content: m.content.map((part: unknown) =>
          isTextPart(part) ? { ...part, text: redactor.redact(part.text) } : part
        ),
      };
    }
    return m;
  });
}
