/**
 * Keeps the release migration range in the docs in step with the Drizzle journal (T-037).
 *
 * This is a source-inspection test: it compares prose in docs/release/DEPLOY-RUNBOOK.md and
 * AGENTS.md against migrations/meta/_journal.json, so there is no code path to call or render and
 * it cannot be a behaviour test. When it fails, a migration was added without bumping the docs:
 * update the head (and the entry count) in the runbook title, intro and checklist, and in the
 * AGENTS.md "migration 0089-NNNN rehearsal" line. Never edit migrations/meta by hand.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");

const journal = JSON.parse(read("migrations/meta/_journal.json")) as {
  entries: { tag: string }[];
};
const RANGE_START = 89;
const numberOf = (tag: string) => Number(tag.slice(0, 4));
const head = numberOf(journal.entries[journal.entries.length - 1].tag);
const releaseCount = journal.entries.filter((e) => numberOf(e.tag) >= RANGE_START).length;
const pad = (n: number) => String(n).padStart(4, "0");

const hint = `Journal head is ${pad(head)} (${releaseCount} entries from ${pad(RANGE_START)}). Update the migration range in docs/release/DEPLOY-RUNBOOK.md and AGENTS.md.`;

describe("deploy runbook migration range matches the journal head", () => {
  it("DEPLOY-RUNBOOK.md title and checklist state the journal head", () => {
    const runbook = read("docs/release/DEPLOY-RUNBOOK.md");
    const title = runbook.split("\n")[0];
    const titleHead = /migrations 0089 through (\d{4})\)/.exec(title)?.[1];
    expect(
      titleHead,
      `runbook title has no "migrations 0089 through NNNN" range. ${hint}`
    ).toBeDefined();
    expect(Number(titleHead), `runbook title head ${titleHead}. ${hint}`).toBe(head);

    const checklist = /Migration rehearsal \(0089 through (\d{4})\)/.exec(runbook)?.[1];
    expect(checklist, `runbook checklist has no rehearsal range. ${hint}`).toBeDefined();
    expect(Number(checklist), `runbook checklist head ${checklist}. ${hint}`).toBe(head);
  });

  it("DEPLOY-RUNBOOK.md states the entry count of the release range", () => {
    const runbook = read("docs/release/DEPLOY-RUNBOOK.md");
    const m = /applies (\d+) journal entries \(0089 through (\d{4})\)/.exec(runbook);
    expect(
      m,
      `runbook intro has no "applies N journal entries (0089 through NNNN)". ${hint}`
    ).not.toBeNull();
    expect(Number(m![2]), `runbook intro head ${m![2]}. ${hint}`).toBe(head);
    expect(Number(m![1]), `runbook intro says ${m![1]} entries. ${hint}`).toBe(releaseCount);
  });

  it("AGENTS.md states the same head", () => {
    const m = /migration 0089-(\d{4}) rehearsal/.exec(read("AGENTS.md"));
    expect(m, `AGENTS.md has no "migration 0089-NNNN rehearsal" line. ${hint}`).not.toBeNull();
    expect(Number(m![1]), `AGENTS.md head ${m![1]}. ${hint}`).toBe(head);
  });
});
