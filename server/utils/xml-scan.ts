/**
 * Linear-time element scanning for untrusted XML-ish text (CAMT.053 bank statements).
 *
 * Replaces regexes of the form `<(?:\w+:)?TAG(?:\s[^>]*)?>([\s\S]*?)</(?:\w+:)?TAG>`, which are
 * quadratic when the closing tag is missing (every opening tag rescans to end of input). The
 * matching rules here are identical to that regex: optional single `prefix:`, the open tag must be
 * followed by `>` or whitespace, and the close tag must be exactly `</[prefix:]TAG>`.
 */

export interface XmlElementMatch {
  /** Index of the opening `<`. */
  start: number;
  /** Raw (unescaped, untrimmed) text between the open and close tags. */
  inner: string;
  /** Index just after the closing `>`. */
  end: number;
}

const isWord = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c === 95 || (c >= 97 && c <= 122);

/** Length of a `\w+:` prefix starting at `i`, or 0 when absent. */
function prefixLength(s: string, i: number): number {
  let j = i;
  while (j < s.length && isWord(s.charCodeAt(j))) j++;
  return j > i && s.charCodeAt(j) === 58 ? j - i + 1 : 0;
}

/** If an opening tag for `tag` starts at `lt` (a `<`), return the index after its `>`; else -1. */
function openTagEnd(s: string, lt: number, tag: string): number {
  const afterLt = lt + 1;
  const pl = prefixLength(s, afterLt);
  const candidates = pl > 0 ? [afterLt + pl, afterLt] : [afterLt];
  for (const nameStart of candidates) {
    if (!s.startsWith(tag, nameStart)) continue;
    const p = nameStart + tag.length;
    const c = s.charCodeAt(p);
    if (c === 62) return p + 1;
    if (/\s/.test(s[p])) {
      const gt = s.indexOf(">", p);
      if (gt !== -1) return gt + 1;
      return -2; // no `>` anywhere after: no later opening tag can match either
    }
  }
  return -1;
}

/** If a closing tag for `tag` starts at `lt` (a `<`, followed by `/`), return index after `>`; else -1. */
function closeTagEnd(s: string, lt: number, tag: string): number {
  const afterSlash = lt + 2;
  const pl = prefixLength(s, afterSlash);
  const candidates = pl > 0 ? [afterSlash + pl, afterSlash] : [afterSlash];
  for (const nameStart of candidates) {
    if (s.startsWith(tag, nameStart) && s.charCodeAt(nameStart + tag.length) === 62) {
      return nameStart + tag.length + 1;
    }
  }
  return -1;
}

/** First `<tag ...>inner</tag>` at or after `from`, in O(length of input). */
export function findXmlElement(s: string, tag: string, from = 0): XmlElementMatch | null {
  let pos = from;
  for (;;) {
    const lt = s.indexOf("<", pos);
    if (lt === -1) return null;
    const innerStart = openTagEnd(s, lt, tag);
    if (innerStart === -2) return null;
    if (innerStart === -1) {
      pos = lt + 1;
      continue;
    }
    let scan = innerStart;
    for (;;) {
      const close = s.indexOf("</", scan);
      if (close === -1) return null; // no closer after this opener => none after later openers
      const end = closeTagEnd(s, close, tag);
      if (end !== -1) return { start: lt, inner: s.slice(innerStart, close), end };
      scan = close + 2;
    }
  }
}

/** All non-overlapping elements for `tag`, in document order. */
export function* iterXmlElements(s: string, tag: string): Generator<XmlElementMatch> {
  let from = 0;
  for (;;) {
    const m = findXmlElement(s, tag, from);
    if (!m) return;
    yield m;
    from = m.end;
  }
}

/**
 * Linear-time equivalent of
 * `/<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|(?=<\/BANKTRANLIST>))/gi` for OFX 1.x SGML,
 * where `</STMTTRN>` may be omitted. Yields each transaction's raw inner text.
 */
export function* iterOfxTransactions(body: string): Generator<string> {
  const positions = (re: RegExp): number[] => {
    const out: number[] = [];
    for (const m of body.matchAll(re)) out.push(m.index);
    return out;
  };
  const starts = positions(/<STMTTRN>/gi);
  const closes = positions(/<\/STMTTRN>/gi);
  const listEnds = positions(/<\/BANKTRANLIST>/gi);
  const OPEN_LEN = "<STMTTRN>".length;
  const CLOSE_LEN = "</STMTTRN>".length;
  let si = 0;
  let ci = 0;
  let li = 0;
  let pos = 0;
  for (;;) {
    while (si < starts.length && starts[si] < pos) si++;
    if (si >= starts.length) return;
    const contentStart = starts[si] + OPEN_LEN;
    // First terminator at or after contentStart (a following <STMTTRN> also terminates).
    while (ci < closes.length && closes[ci] < contentStart) ci++;
    while (li < listEnds.length && listEnds[li] < contentStart) li++;
    let ni = si + 1;
    while (ni < starts.length && starts[ni] < contentStart) ni++;
    const nextStart = ni < starts.length ? starts[ni] : Infinity;
    const nextClose = ci < closes.length ? closes[ci] : Infinity;
    const nextList = li < listEnds.length ? listEnds[li] : Infinity;
    const stop = Math.min(nextStart, nextClose, nextList);
    if (stop === Infinity) return;
    yield body.slice(contentStart, stop);
    // Only </STMTTRN> is consumed; lookahead terminators leave the cursor on them.
    pos = stop === nextClose ? stop + CLOSE_LEN : stop;
  }
}
