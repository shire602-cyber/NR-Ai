/**
 * Linear-time matcher for bank reconciliation rule regexes (R06-15, T-399).
 *
 * Rule patterns come from tenants and are evaluated on the event loop, so they never reach V8's
 * backtracking engine. The accepted subset is compiled to a Thompson NFA and simulated with a
 * position set: O(len(input) x states), unanchored search via a start state at every position.
 *
 * Subset: literals, escapes, character classes, ".", "^", "$", \b, \B, quantifiers ? * + {n}
 * {n,m} {n,} on atoms and groups (lazy "?" suffix accepted, irrelevant for a boolean test),
 * groups ("(...)" and "(?:...)") and alternation. Backreferences, lookarounds, named groups and
 * property escapes are rejected. Quantified groups are safe here: a state is added at most once
 * per input position, so empty loops terminate and the work stays O(len x states). The compiled
 * program is capped at MAX_STATES states (repeat counts expand into states).
 * Matching is case-insensitive over UTF-16 code units, like `new RegExp(p, "i")`.
 */

export const MAX_PATTERN_LENGTH = 300;
export const MAX_REPEAT_COUNT = 100;
// T-416: 500 (was 2000) cuts the worst accepted test from ~83 ms to ~20 ms at 1000 chars. We cap
// states rather than slicing the input because slicing would change what `$`/`\b` anchors see.
export const MAX_STATES = 500;

export type CompiledRule =
  | {
      ok: true;
      test(input: string): boolean;
      /** NFA state count (<= MAX_STATES). */
      states: number;
      /** Work units (state visits) spent by the most recent test(); <= (input.length + 1) * states. */
      lastSteps(): number;
    }
  | { ok: false; reason: string };

type Node =
  | { t: "atom"; src: string }
  | { t: "assert"; k: "bol" | "eol" | "wb" | "nwb" }
  | { t: "seq"; items: Node[] }
  | { t: "alt"; alts: Node[] }
  | { t: "rep"; atom: Node; min: number; max: number };

class Reject extends Error {}

class Parser {
  i = 0;
  depth = 0;
  constructor(private p: string) {}

  parseAlt(): Node {
    const alts: Node[] = [this.parseSeq()];
    while (this.p[this.i] === "|") {
      this.i++;
      alts.push(this.parseSeq());
    }
    return alts.length === 1 ? alts[0] : { t: "alt", alts };
  }

  parseSeq(): Node {
    const p = this.p;
    const items: Node[] = [];
    while (this.i < p.length && p[this.i] !== "|" && p[this.i] !== ")") {
      const c = p[this.i];
      let node: Node;
      let quantifiable = true;
      if (c === "\\") {
        const n = p[this.i + 1];
        if (n === undefined) throw new Reject("Pattern ends with a backslash");
        if (/[1-9kK]/.test(n)) throw new Reject("Backreferences are not allowed");
        if (/[pP]/.test(n)) throw new Reject("Unicode property escapes are not allowed");
        if (n === "b" || n === "B") {
          this.i += 2;
          node = { t: "assert", k: n === "b" ? "wb" : "nwb" };
          quantifiable = false;
        } else {
          let len = 2;
          const rest = p.slice(this.i + 2);
          if (n === "x" && /^[0-9a-fA-F]{2}/.test(rest)) len = 4;
          else if (n === "u" && /^[0-9a-fA-F]{4}/.test(rest)) len = 6;
          else if (n === "c" && /^[a-zA-Z]/.test(rest)) len = 3;
          else if (n === "0" && /^[0-9]/.test(rest))
            throw new Reject("Octal escapes are not allowed");
          node = { t: "atom", src: p.slice(this.i, this.i + len) };
          this.i += len;
        }
      } else if (c === "[") {
        let j = this.i + 1;
        while (j < p.length && p[j] !== "]") j += p[j] === "\\" ? 2 : 1;
        if (j >= p.length) throw new Reject("Unterminated character class");
        node = { t: "atom", src: p.slice(this.i, j + 1) };
        this.i = j + 1;
      } else if (c === "(") {
        if (p[this.i + 1] === "?") {
          if (p.slice(this.i, this.i + 3) !== "(?:")
            throw new Reject("Lookarounds and named groups are not allowed");
          this.i += 3;
        } else this.i++;
        if (++this.depth > 20) throw new Reject("Groups are nested too deeply");
        node = this.parseAlt();
        if (p[this.i] !== ")") throw new Reject("Unbalanced parenthesis");
        this.i++;
        this.depth--;
      } else if (c === "^" || c === "$") {
        this.i++;
        node = { t: "assert", k: c === "^" ? "bol" : "eol" };
        quantifiable = false;
      } else if (c === "+" || c === "*" || c === "?") {
        throw new Reject(
          items.length ? "Nested quantifiers are not allowed" : "Quantifier has nothing to repeat"
        );
      } else if (c === "{") {
        const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(p.slice(this.i));
        if (m) throw new Reject("Quantifier has nothing to repeat");
        node = { t: "atom", src: "\\{" };
        this.i++;
      } else {
        node = { t: "atom", src: c === "." ? "." : c };
        this.i++;
      }
      // optional quantifier
      const q = p[this.i];
      if (q === "+" || q === "*" || q === "?" || q === "{") {
        let min = 0;
        let max = 0;
        let len = 1;
        if (q === "+") {
          min = 1;
          max = Infinity;
        } else if (q === "*") {
          max = Infinity;
        } else if (q === "?") {
          max = 1;
        } else {
          const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(p.slice(this.i));
          if (!m)
            len = 0; // literal brace, handled as an atom on the next iteration
          else {
            min = Number(m[1]);
            max = m[2] ? (m[3] === "" ? Infinity : Number(m[3])) : min;
            len = m[0].length;
            if (min > MAX_REPEAT_COUNT || (max !== Infinity && max > MAX_REPEAT_COUNT))
              throw new Reject("Repeat count is too large");
            if (max < min) throw new Reject("Numbers out of order in {} quantifier");
          }
        }
        if (len > 0) {
          if (!quantifiable) throw new Reject("Quantifier has nothing to repeat");
          this.i += len;
          if (p[this.i] === "?") this.i++; // lazy modifier
          const after = p[this.i];
          if (after === "+" || after === "*" || after === "?")
            throw new Reject("Nested quantifiers are not allowed");
          if (after === "{" && /^\{(\d+)(?:(,)(\d*))?\}/.test(p.slice(this.i)))
            throw new Reject("Nested quantifiers are not allowed");
          node = { t: "rep", atom: node, min, max };
        }
      }
      items.push(node);
    }
    return { t: "seq", items };
  }
}

// NFA states: kind 0 char (atom,out), 1 split (out,out2), 2 assert (aux=kind,out), 3 match.
const K_CHAR = 0;
const K_SPLIT = 1;
const K_ASSERT = 2;
const K_MATCH = 3;
const K_OPTCHAR = 4; // consume one char (out) or skip straight to out2: one state per optional copy
const A_BOL = 0;
const A_EOL = 1;
const A_WB = 2;
const A_NWB = 3;

class Nfa {
  kind: number[] = [];
  a: number[] = []; // atom index or assert kind
  out: number[] = [];
  out2: number[] = [];
  atoms: Array<{ re: RegExp; cache: Int8Array }> = [];
  private atomIndex = new Map<string, number>();

  add(kind: number, a: number, out: number, out2 = -1): number {
    if (this.kind.length >= MAX_STATES) throw new Reject("Pattern is too complex");
    this.kind.push(kind);
    this.a.push(a);
    this.out.push(out);
    this.out2.push(out2);
    return this.kind.length - 1;
  }

  atom(src: string): number {
    let idx = this.atomIndex.get(src);
    if (idx === undefined) {
      let re: RegExp;
      try {
        re = new RegExp(`^(?:${src})$`, "i"); // compiled only; run on a single code unit
      } catch {
        throw new Reject("Invalid regular expression");
      }
      idx = this.atoms.length;
      this.atoms.push({ re, cache: new Int8Array(256) });
      this.atomIndex.set(src, idx);
    }
    return idx;
  }

  /** Build `node` so that on success control continues at `next`; returns the entry state. */
  build(node: Node, next: number): number {
    switch (node.t) {
      case "atom":
        return this.add(K_CHAR, this.atom(node.src), next);
      case "assert":
        return this.add(
          K_ASSERT,
          node.k === "bol" ? A_BOL : node.k === "eol" ? A_EOL : node.k === "wb" ? A_WB : A_NWB,
          next
        );
      case "seq": {
        let cur = next;
        for (let k = node.items.length - 1; k >= 0; k--) cur = this.build(node.items[k], cur);
        return cur;
      }
      case "alt": {
        let cur = this.build(node.alts[node.alts.length - 1], next);
        for (let k = node.alts.length - 2; k >= 0; k--)
          cur = this.add(K_SPLIT, -1, this.build(node.alts[k], next), cur);
        return cur;
      }
      case "rep": {
        const atom = node.atom.t === "atom" ? this.atom(node.atom.src) : -1;
        let cur = next;
        if (node.max === Infinity) {
          if (atom >= 0) {
            cur = this.add(K_OPTCHAR, atom, -1, next);
            this.out[cur] = cur;
          } else {
            cur = this.add(K_SPLIT, -1, -1, next);
            this.out[cur] = this.build(node.atom, cur);
          }
        } else {
          for (let k = 0; k < node.max - node.min; k++)
            cur =
              atom >= 0
                ? this.add(K_OPTCHAR, atom, cur, next)
                : this.add(K_SPLIT, -1, this.build(node.atom, cur), next);
        }
        for (let k = 0; k < node.min; k++) cur = this.build(node.atom, cur);
        return cur;
      }
    }
  }
}

const isWord = (code: number): boolean =>
  (code >= 48 && code <= 57) ||
  (code >= 65 && code <= 90) ||
  code === 95 ||
  (code >= 97 && code <= 122);

interface Program {
  kind: Int8Array;
  aux: Int32Array;
  out: Int32Array;
  out2: Int32Array;
  atoms: Array<{ re: RegExp; cache: Int8Array }>;
  start: number;
}

/** Runs the program; `stats.steps` receives the number of state visits. */
function run(prog: Program, input: string, stats: { steps: number }): boolean {
  const { kind, aux, out, out2, atoms, start } = prog;
  const n = kind.length;
  const mark = new Int32Array(n).fill(-1);
  let cur = new Int32Array(n);
  let nxt = new Int32Array(n);
  let curLen = 0;
  let nxtLen = 0;
  const stack = new Int32Array(2 * n + 4);
  let sp = 0;
  let steps = 0;
  const len = input.length;

  // Add `s0` and its epsilon closure at position `pos` to `nxt` (list for position pos).
  const addClosure = (s0: number, pos: number): boolean => {
    if (mark[s0] === pos) return false;
    stack[sp++] = s0;
    let matched = false;
    while (sp > 0) {
      const s = stack[--sp];
      if (mark[s] === pos) continue;
      mark[s] = pos;
      steps++;
      const k = kind[s];
      if (k === K_SPLIT) {
        stack[sp++] = out2[s];
        stack[sp++] = out[s];
      } else if (k === K_ASSERT) {
        const as = aux[s];
        let ok: boolean;
        if (as === A_BOL) ok = pos === 0;
        else if (as === A_EOL) ok = pos === len;
        else {
          const before = pos > 0 && isWord(input.charCodeAt(pos - 1));
          const after = pos < len && isWord(input.charCodeAt(pos));
          ok = as === A_WB ? before !== after : before === after;
        }
        if (ok) stack[sp++] = out[s];
      } else if (k === K_MATCH) matched = true;
      else {
        nxt[nxtLen++] = s;
        if (k === K_OPTCHAR) stack[sp++] = out2[s];
      }
    }
    return matched;
  };

  const finish = (r: boolean): boolean => {
    stats.steps = steps;
    return r;
  };
  for (let pos = 0; pos <= len; pos++) {
    // `nxt` currently holds states reached at `pos`; add the unanchored start.
    if (addClosure(start, pos)) return finish(true);
    if (pos === len) break;
    [cur, nxt] = [nxt, cur];
    curLen = nxtLen;
    nxtLen = 0;
    const code = input.charCodeAt(pos);
    const ch = input[pos];
    for (let x = 0; x < curLen; x++) {
      const s = cur[x];
      const at = atoms[aux[s]];
      let hit: number;
      if (code < 256) {
        hit = at.cache[code];
        if (hit === 0) at.cache[code] = hit = at.re.test(ch) ? 1 : 2;
      } else hit = at.re.test(ch) ? 1 : 2;
      if (hit === 1 && addClosure(out[s], pos + 1)) return finish(true);
    }
  }
  return finish(false);
}

/** Compile a rule pattern into a linear-time tester, or say why it is not allowed. */
export function compileRule(pattern: string): CompiledRule {
  if (pattern.length > MAX_PATTERN_LENGTH) return { ok: false, reason: "Pattern is too long" };
  try {
    const parser = new Parser(pattern);
    const ast = parser.parseAlt();
    if (parser.i < pattern.length) throw new Reject("Unbalanced parenthesis");
    const nfa = new Nfa();
    const match = nfa.add(K_MATCH, -1, -1);
    const start = nfa.build(ast, match);
    const prog: Program = {
      kind: Int8Array.from(nfa.kind),
      aux: Int32Array.from(nfa.a),
      out: Int32Array.from(nfa.out),
      out2: Int32Array.from(nfa.out2),
      atoms: nfa.atoms,
      start,
    };
    const stats = { steps: 0 };
    return {
      ok: true,
      test: (input: string) => run(prog, input, stats),
      states: prog.kind.length,
      lastSteps: () => stats.steps,
    };
  } catch (err) {
    if (err instanceof Reject) return { ok: false, reason: err.message };
    throw err;
  }
}
