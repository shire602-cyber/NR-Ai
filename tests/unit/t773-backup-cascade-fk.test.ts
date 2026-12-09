/**
 * T-773: merge restore must drop a company-scoped row whose cascade FK points at a child row that
 * the merge dropped (the live child set is authoritative). Synthetic metadata: no real table has
 * this shape today.
 */
import { describe, expect, it } from "vitest";
import {
  dropChildrenOfLiveParents,
  type FkRow,
  type ManifestTable,
  type RestoreTable,
} from "../../server/services/backup.service";

const P_LIVE = "aaaaaaaa-0000-4000-8000-000000000001";
const P_NEW = "aaaaaaaa-0000-4000-8000-000000000002";
const L_DROP = "bbbbbbbb-0000-4000-8000-000000000001";
const L_KEEP = "bbbbbbbb-0000-4000-8000-000000000002";

const table = (name: string, scope: "company" | "child", columns: string[]): ManifestTable => ({
  name,
  scope,
  predicate: "true",
  pk: ["id"],
  columns,
  notNull: [],
  required: [],
  deferred: [],
  appendOnly: false,
});
const entry = (t: ManifestTable, rows: Record<string, unknown>[]): RestoreTable => ({
  table: t,
  json: JSON.stringify(rows),
  rowCount: rows.length,
  protectingFks: [],
});
const fk = (t: string, c: string, rt: string, cascades: boolean, nullable = "NO"): FkRow => ({
  table_name: t,
  column_name: c,
  ref_table: rt,
  ref_column: "id",
  is_nullable: nullable,
  columns: [c],
  ref_columns: ["id"],
  cascades,
  ref_type: "uuid",
});

// parents (company) <- lines (child, cascade) <- notes (company, cascade to a line)
const fks = [
  fk("lines", "parent_id", "parents", true),
  fk("notes", "line_id", "lines", true, "YES"),
];

function plan() {
  return [
    entry(table("parents", "company", ["id", "company_id"]), [{ id: P_LIVE }, { id: P_NEW }]),
    entry(table("lines", "child", ["id", "parent_id"]), [
      { id: L_DROP, parent_id: P_LIVE },
      { id: L_KEEP, parent_id: P_NEW },
    ]),
    entry(table("notes", "company", ["id", "company_id", "line_id"]), [
      { id: "n1", line_id: L_DROP },
      { id: "n2", line_id: L_KEEP },
      { id: "n3", line_id: null },
    ]),
  ];
}

function client(liveParents: string[], liveLines: string[]) {
  return {
    query: async (sql: string) => {
      const live = sql.includes('FROM "parents"') ? liveParents : liveLines;
      return { rows: live.map((v) => ({ v })), rowCount: live.length };
    },
  };
}

describe("T-773 cascade FK from a non-child table to a dropped child row", () => {
  it("drops the owning company-scoped row, keeps unrelated and unreferenced rows", async () => {
    const out = await dropChildrenOfLiveParents(client([P_LIVE], []) as never, plan(), fks);
    const rows = (n: string) =>
      JSON.parse(out.find((e) => e.table.name === n)!.json) as Array<{ id: string }>;
    expect(rows("lines").map((r) => r.id)).toEqual([L_KEEP]);
    expect(rows("notes").map((r) => r.id)).toEqual(["n2", "n3"]);
    expect(out.find((e) => e.table.name === "notes")!.rowCount).toBe(2);
  });

  it("keeps the row when the dropped child still exists live", async () => {
    const out = await dropChildrenOfLiveParents(client([P_LIVE], [L_DROP]) as never, plan(), fks);
    expect(out.find((e) => e.table.name === "notes")!.rowCount).toBe(3);
  });
});
