/**
 * T-764: since T-598 postDraft treats a pending draft as needing a checker even with no threshold,
 * which also reaches the opts-less system callers (autonomous GL, bank reconciliation). The
 * approval threshold applies to manual journals only: POST /api/journal/:id/post must never put a
 * system-generated draft into the approval queue.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function addMember(owner: Tenant, member: Tenant, role: string) {
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    owner.company.id,
    member.user.id,
    role,
  ]);
}

async function accountId(companyId: string, code: string): Promise<string> {
  const rows = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id=$1 AND code=$2`,
    [companyId, code]
  );
  return rows[0].id;
}

async function stateOf(id: string) {
  const rows = await h.sql<{ status: string; approval_status: string | null }>(
    `SELECT status, approval_status FROM journal_entries WHERE id=$1`,
    [id]
  );
  return rows[0];
}

describe("T-764 postDraft approval applies to manual journals only", () => {
  async function setup() {
    const owner = await h.createTenant({ name: "T764Owner" });
    const maker = await h.createTenant({ name: "T764Maker" });
    const bookkeeper = await h.createTenant({ name: "T764Book" });
    await addMember(owner, maker, "accountant");
    await addMember(owner, bookkeeper, "bookkeeper");
    const base = `/api/companies/${owner.company.id}`;
    const s = await owner.as.put(`${base}/journal/settings`, { manualApprovalThreshold: 100 });
    expect(s.status, s.text).toBe(200);
    const debit = await accountId(owner.company.id, "1060");
    const credit = await accountId(owner.company.id, "1020");
    const draft = async (amount: number, source: string) => {
      const r = await maker.as.post(`${base}/journal`, {
        date: "2026-01-15",
        description: `T764 ${source} ${amount}`,
        status: "draft",
        lines: [
          { accountId: debit, debit: amount, credit: 0 },
          { accountId: credit, debit: 0, credit: amount },
        ],
      });
      expect(r.status, r.text).toBeLessThan(300);
      const id = r.body.id as string;
      // A draft written by a system module carries its own source, not "manual".
      if (source !== "manual") {
        await h.sql(`UPDATE journal_entries SET source=$2 WHERE id=$1`, [id, source]);
      }
      return id;
    };
    return { maker, bookkeeper, owner, draft };
  }

  it("control: a manual draft above the threshold is still made pending by its maker", async () => {
    const { maker, draft } = await setup();
    const id = await draft(500, "manual");
    const res = await maker.as.post(`/api/journal/${id}/post`, {});
    expect(res.status, res.text).toBe(202);
    expect(res.body.code).toBe("APPROVAL_REQUIRED");
    expect(await stateOf(id)).toMatchObject({ status: "draft", approval_status: "pending" });
  });

  it("a system-generated draft above the threshold posts and is never made pending", async () => {
    const { maker, draft } = await setup();
    const id = await draft(500, "bank_reconciliation");
    const res = await maker.as.post(`/api/journal/${id}/post`, {});
    expect(res.status, res.text).toBe(200);
    expect(res.body.status).toBe("posted");
    const state = await stateOf(id);
    expect(state.status).toBe("posted");
    expect(state.approval_status).not.toBe("pending");
  });

  it("a non-approver role posts a system-generated draft through the route (no checker needed)", async () => {
    const { bookkeeper, draft } = await setup();
    const id = await draft(500, "ai_autopilot");
    const res = await bookkeeper.as.post(`/api/journal/${id}/post`, {});
    expect(res.status, res.text).toBe(200);
    expect((await stateOf(id)).status).toBe("posted");
  });

  it("a maker cannot edit a system draft's lines to push a large amount past the threshold", async () => {
    const { maker, owner, draft } = await setup();
    const id = await draft(50, "bank_reconciliation");
    const debit = await accountId(owner.company.id, "1060");
    const credit = await accountId(owner.company.id, "1020");
    const res = await maker.as.put(`/api/journal/${id}`, {
      date: "2026-01-15",
      description: "T764 tampered",
      status: "posted",
      lines: [
        { accountId: debit, debit: 1_000_000, credit: 0 },
        { accountId: credit, debit: 0, credit: 1_000_000 },
      ],
    });
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("SYSTEM_DRAFT_NOT_EDITABLE");
    expect((await stateOf(id)).status).toBe("draft");
    const lines = await h.sql<{ debit: string }>(
      `SELECT debit::text FROM journal_lines WHERE entry_id=$1 AND debit > 0`,
      [id]
    );
    expect(Number(lines[0].debit)).toBe(50);
  });
});
