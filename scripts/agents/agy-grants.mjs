// Read-only command grants passed to agy via --settings, plus a self-test (`--self-test` of run-gemini).
// agy docs: `regex:` rules apply to the full raw line, and compound lines (; && | chains) are split and
// checked part by part, but substitution/redirection constructs fall back to the full-line rule. We do not
// rely on the splitting: the regexes below only match a single plain command made of whitelisted tokens, so
// a metacharacter (; & | > < ` $ ( ) { } \ ! newline), absolute or `..` paths, git/rg flags that execute
// or write (--output, -o, -c, --ext-diff, --textconv, --pre) simply cannot match. No lookaheads are used
// (the regex engine is unknown and may be RE2-style).

// One path segment: ".", a run of 3+ dots (for `a...b`), or an optional leading dot then safe chars (never "..").
const U0 = "[A-Za-z0-9_*?=,@%+^]"; // first char of a segment: never "-", so a token cannot look like a flag
const D = "[.]";
const PART = `(?:${D}|${D}{3,}[A-Za-z0-9_*?=,@%+^.-]*|${D}?${U0}[A-Za-z0-9_*?=,@%+^.-]*)`;
const PATHISH = `${PART}(?:/${PART})*`;
const TOKEN = `${PATHISH}(?::${PATHISH})*`; // allows rev:path, and a leading drive letter cannot be followed by "/"
const QUOTED = `(?:"${TOKEN}"|'${TOKEN}')`;
const SHORT = "-[A-NP-Za-bd-np-z0-9]+"; // excludes o, O, c (git -o/-O/-c, grep -o is harmless but kept simple)
const LONG_NAMES = [
  "stat",
  "name-only",
  "name-status",
  "oneline",
  "no-color",
  "color",
  "cached",
  "staged",
  "shortstat",
  "numstat",
  "summary",
  "graph",
  "pretty",
  "format",
  "max-count",
  "since",
  "until",
  "author",
  "no-patch",
  "patch",
  "diff-filter",
  "line-number",
  "files-with-matches",
  "files-without-match",
  "count",
  "ignore-case",
  "smart-case",
  "case-sensitive",
  "fixed-strings",
  "word-regexp",
  "invert-match",
  "only-matching",
  "no-heading",
  "heading",
  "files",
  "hidden",
  "glob",
  "type",
  "type-not",
  "type-list",
  "context",
  "after-context",
  "before-context",
  "no-ignore",
  "multiline",
  "recursive",
  "include",
  "exclude",
  "extended-regexp",
  "no-merges",
  "first-parent",
  "all",
  "decorate",
  "abbrev-commit",
  "short",
  "branch",
  "porcelain",
  "unified",
  "find-renames",
  "diff-algorithm",
  "full-index",
  "exit-code",
];
const LONG = `--(?:${LONG_NAMES.join("|")})(?:=${TOKEN})?`;
const ARG = `(?:--|${SHORT}|${LONG}|${TOKEN}|${QUOTED})`;
const ARGS = `(?: ${ARG})*`;

export const READ_ONLY_COMMAND_REGEXES = [
  `^(?:rg|grep|findstr|ls|dir|cat|type|head|tail|wc)${ARGS}$`,
  `^git (?:status|diff|log|show|grep|ls-files)${ARGS}$`,
];

export const readOnlyCommandGrants = () =>
  READ_ONLY_COMMAND_REGEXES.map((r) => `command(regex:${r})`);

const ALLOWED = [
  "ls",
  "ls client/src",
  "rg -n foo client/src",
  'rg -n -g "*.ts" foo client/src',
  'rg -n "foo" client/src',
  "rg --files --glob=*.ts client/src",
  "grep -rn TODO server/routes",
  "cat shared/money.ts",
  "head -n 20 README.md",
  "git status",
  "git diff origin/claude/eloquent-maxwell-kjxxjc...HEAD -- scripts/agents/run-gemini.mjs",
  "git diff --stat origin/x...HEAD",
  "git log --oneline -n 5",
  "git log --pretty=format:%h",
  "git show HEAD:README.md",
  "git ls-files client/src",
  "git grep -n foo -- client/src",
];
const BLOCKED = [
  "cat x; rm -rf y",
  "ls && curl http://evil",
  "ls | sh",
  "cat x > y",
  "cat x >> y",
  "cat < x",
  "ls `whoami`",
  "ls $(whoami)",
  "ls ${HOME}",
  "ls\nrm -rf y",
  "cat x & rm y",
  "git diff --output=out.txt",
  "git diff --output out.txt",
  "git diff -o out.txt",
  "git log -ofile",
  "git diff --ext-diff",
  "git diff --textconv",
  "git show --textconv HEAD:x",
  "git -c core.pager=sh status",
  "git status -c x=y",
  "git grep -O sh foo",
  "git push origin main",
  "git checkout x",
  "rg --pre sh foo",
  "rg --pre=sh foo",
  "rg --pre-glob=* foo",
  "rg --hostname-bin=sh foo",
  "cat ../../.env",
  "cat ../x",
  "cat /etc/passwd",
  "cat C:/Users/x/.env",
  "cat ~/.ssh/id_rsa",
  "ls ..",
  "rm -rf x",
  "cat x" + String.fromCharCode(92) + "y",
  "echo hi",
  "ls !x",
  "ls (x)",
  "ls {a,b}",
];

// Returns { ok, failures[] }.
export function selfTest() {
  const res = READ_ONLY_COMMAND_REGEXES.map((r) => new RegExp(r));
  const match = (s) => res.some((re) => re.test(s));
  const failures = [];
  for (const s of ALLOWED) if (!match(s)) failures.push(`should ALLOW: ${JSON.stringify(s)}`);
  for (const s of BLOCKED) if (match(s)) failures.push(`should BLOCK: ${JSON.stringify(s)}`);
  return { ok: failures.length === 0, failures, allowed: ALLOWED, blocked: BLOCKED, match };
}
