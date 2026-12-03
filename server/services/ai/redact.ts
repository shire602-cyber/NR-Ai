// Optional PII masking before text leaves the server for an external model
// provider (R17-26). Controlled by AI_REDACT_PII=true. Masks UAE TRNs, IBANs, email
// addresses, phone numbers and any explicitly supplied names (customers, contacts).
// Masking is reversible within one request through the returned `restore` function.

const TRN_RE = /\b100[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b|\b\d{15}\b/g;
const IBAN_RE = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Phone-like digit runs, minus things that only look like one in accounting text: ISO dates
// (2026-03-31), day-first dates (31-03-2026, 31.03.2026) and plain decimal amounts (1234567.89).
// The lookbehind keeps a run that starts inside a longer number (the tail of a date range) out.
const PHONE_RE =
  /(?<![\w.])(?<!\d[-./])\+?(?!\d{4}-\d{2}-\d{2}(?!\d)|\d{1,2}[.-]\d{1,2}[.-]\d{4}(?!\d)|\d+\.\d{1,4}(?![\d.]))\d[\d\s().-]{8,16}\d(?![\w.])/g;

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
      out = out.replace(PHONE_RE, (m) => token("PHONE", m));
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
