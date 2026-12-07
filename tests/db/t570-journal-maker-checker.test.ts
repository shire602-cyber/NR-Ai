/**
 * T-570: a non-creator without an approver role (bookkeeper holds ledger.post) must not be able to
 * post another user's pending / above-threshold manual journal through POST /post or PUT status=posted.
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

async function statusOf(id: string): Promise<string> {
  const rows = await h.sql<{ status: string }>(`SELECT status FROM journal_entries WHERE id=$1`, [
    id,
  ]);
  return rows[0].status;
}

describe("T-570 journal maker-checker bypass", () => {
  async function setup() {
    const owner = await h.createTenant({ name: "T570Owner" });
    const maker = await h.createTenant({ name: "T570Maker" });
    const bookkeeper = await h.createTenant({ name: "T570Book" });
    const checker = await h.createTenant({ name: "T570Checker" });
    await addMember(owner, maker, "accountant");
    await addMember(owner, bookkeeper, "bookkeeper");
    await addMember(owner, checker, "accountant");
    const base = `/api/companies/${owner.company.id}`;
    const s = await owner.as.put(`${base}/journal/settings`, { manualApprovalThreshold: 100 });
    expect(s.status, s.text).toBe(200);
    const debit = await accountId(owner.company.id, "1060");
    const credit = await accountId(owner.company.id, "1020");
    const draft = async (amount: number) => {
      const r = await maker.as.post(`${base}/journal`, {
        date: "2026-01-15",
        description: `T570 ${amount}`,
        status: "draft",
        lines: [
          { accountId: debit, debit: amount, credit: 0 },
          { accountId: credit, debit: 0, credit: amount },
        ],
      });
      expect(r.status, r.text).toBeLessThan(300);
      return r.body.id as string;
    };
    return { maker, bookkeeper, checker, draft, debit, credit };
  }

  it("refuses a bookkeeper posting an above-threshold draft; an approver can; below threshold unchanged", async () => {
    const { maker, bookkeeper, checker, draft } = await setup();

    // Maker's own post requests approval (creator path unchanged).
    const big = await draft(500);
    const req = await maker.as.post(`/api/journal/${big}/post`, {});
    expect(req.status, req.text).toBe(202);
    expect(req.body.code).toBe("APPROVAL_REQUIRED");

    const denied = await bookkeeper.as.post(`/api/journal/${big}/post`, {});
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body.code).toBe("APPROVER_ROLE_REQUIRED");
    expect(await statusOf(big)).toBe("draft");

    const ok = await checker.as.post(`/api/journal/${big}/post`, {});
    expect(ok.status, ok.text).toBe(200);
    expect(await statusOf(big)).toBe("posted");

    // Below threshold: a non-creator bookkeeper still posts.
    const small = await draft(50);
    const sm = await bookkeeper.as.post(`/api/journal/${small}/post`, {});
    expect(sm.status, sm.text).toBe(200);
    expect(await statusOf(small)).toBe("posted");
  });

  it("refuses the PUT status=posted path for a bookkeeper on an above-threshold draft", async () => {
    const { bookkeeper, checker, draft, debit, credit } = await setup();
    const id = await draft(500);
    const body = {
      date: "2026-01-15",
      description: "T570 put",
      status: "posted",
      lines: [
        { accountId: debit, debit: 500, credit: 0 },
        { accountId: credit, debit: 0, credit: 500 },
      ],
    };
    const denied = await bookkeeper.as.put(`/api/journal/${id}`, body);
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body.code).toBe("APPROVER_ROLE_REQUIRED");
    expect(await statusOf(id)).toBe("draft");

    const ok = await checker.as.put(`/api/journal/${id}`, body);
    expect(ok.status, ok.text).toBe(200);
    expect(await statusOf(id)).toBe("posted");
  });

  it("boundary: exactly the threshold needs no approver; just above does; pending needs one at any amount", async () => {
    const { bookkeeper, draft } = await setup();
    const atThreshold = await draft(100);
    const a = await bookkeeper.as.post(`/api/journal/${atThreshold}/post`, {});
    expect(a.status, a.text).toBe(200);

    const above = await draft(100.01);
    const b = await bookkeeper.as.post(`/api/journal/${above}/post`, {});
    expect(b.status, b.text).toBe(403);
    expect(await statusOf(above)).toBe("draft");

    const small = await draft(50);
    await h.sql(`UPDATE journal_entries SET approval_status='pending' WHERE id=$1`, [small]);
    const c = await bookkeeper.as.post(`/api/journal/${small}/post`, {});
    expect(c.status, c.text).toBe(403);
    expect(c.body.code).toBe("APPROVER_ROLE_REQUIRED");
    expect(await statusOf(small)).toBe("draft");
  });

  it("kernel: postDraft with actorMayApprove=false refuses a non-creator on an above-threshold draft", async () => {
    const { maker, bookkeeper, draft } = await setup();
    const id = await draft(500);
    const { postDraft } = await import("../../server/ledger");
    const companyId = (
      await h.sql<{ company_id: string }>(`SELECT company_id FROM journal_entries WHERE id=$1`, [
        id,
      ])
    )[0].company_id;
    await expect(
      postDraft(
        id,
        { actorId: bookkeeper.user.id, companyId },
        { approvalThresholdFils: 10_000, actorMayApprove: false }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "APPROVER_ROLE_REQUIRED" });
    expect(await statusOf(id)).toBe("draft");
    // The creator still gets the 409 request-approval path, an approver-capable actor posts.
    await expect(
      postDraft(
        id,
        { actorId: maker.user.id, companyId },
        { approvalThresholdFils: 10_000, actorMayApprove: false }
      )
    ).rejects.toMatchObject({ statusCode: 409, code: "APPROVAL_REQUIRED" });
    await postDraft(
      id,
      { actorId: bookkeeper.user.id, companyId },
      { approvalThresholdFils: 10_000, actorMayApprove: true }
    );
    expect(await statusOf(id)).toBe("posted");
  });

  it("[T-598] kernel: a pending draft needs an approver even when no threshold is passed", async () => {
    const { bookkeeper, checker, draft } = await setup();
    const { postDraft } = await import("../../server/ledger");
    const id = await draft(50);
    const companyId = (
      await h.sql<{ company_id: string }>(`SELECT company_id FROM journal_entries WHERE id=$1`, [
        id,
      ])
    )[0].company_id;
    await h.sql(`UPDATE journal_entries SET approval_status='pending' WHERE id=$1`, [id]);

    await expect(
      postDraft(id, { actorId: bookkeeper.user.id, companyId }, { actorMayApprove: false })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "APPROVER_ROLE_REQUIRED",
      details: { thresholdFils: null },
    });
    expect(await statusOf(id)).toBe("draft");

    // An approver-capable actor posts it (and no threshold means no approval stamp is needed).
    await postDraft(id, { actorId: checker.user.id, companyId }, { actorMayApprove: true });
    expect(await statusOf(id)).toBe("posted");

    // A non-pending draft without a threshold is unchanged for a non-approver.
    const plain = await draft(60);
    await postDraft(plain, { actorId: bookkeeper.user.id, companyId }, { actorMayApprove: false });
    expect(await statusOf(plain)).toBe("posted");
  });

  it("[T-598] race: a concurrent edit-and-submit versus a non-approver post never posts an unapproved above-threshold entry", async () => {
    const { maker, bookkeeper, draft, debit, credit } = await setup();
    const { postDraft, updateDraftEntry, submitForApproval } = await import("../../server/ledger");
    const THRESHOLD_FILS = 10_000;
    const outcomes = new Set<string>();

    for (let i = 0; i < 6; i++) {
      const id = await draft(50); // below the 100 AED threshold
      const companyId = (
        await h.sql<{ company_id: string }>(`SELECT company_id FROM journal_entries WHERE id=$1`, [
          id,
        ])
      )[0].company_id;

      const edit = (async () => {
        await updateDraftEntry(
          id,
          {
            date: "2026-01-15",
            memo: "T598 raised",
            lines: [
              { accountId: debit, debitFils: 50_000 },
              { accountId: credit, creditFils: 50_000 },
            ],
          },
          { actorId: maker.user.id, companyId }
        );
        await submitForApproval(id, { actorId: maker.user.id, companyId });
      })();
      const post = postDraft(
        id,
        { actorId: bookkeeper.user.id, companyId },
        { approvalThresholdFils: THRESHOLD_FILS, actorMayApprove: false }
      );
      const [editR, postR] = await Promise.allSettled([edit, post]);

      const row = (
        await h.sql<{
          status: string;
          approval_status: string | null;
          approved_by: string | null;
          total: string;
        }>(
          `SELECT je.status, je.approval_status, je.approved_by,
                  (SELECT COALESCE(SUM(jl.debit), 0)::text FROM journal_lines jl WHERE jl.entry_id = je.id) AS total
             FROM journal_entries je WHERE je.id = $1`,
          [id]
        )
      )[0];

      if (postR.status === "fulfilled") {
        // The post won: it posted the pre-edit total and the edit lost.
        outcomes.add("post-won");
        expect(row.status).toBe("posted");
        expect(Number(row.total)).toBe(50);
        expect(row.approved_by).toBeNull();
        expect(editR.status).toBe("rejected");
        expect((editR as PromiseRejectedResult).reason).toMatchObject({
          code: "ENTRY_NOT_DRAFT",
        });
      } else {
        // The edit won (or at least landed first): the post was refused and nothing was posted.
        outcomes.add("post-refused");
        expect((postR as PromiseRejectedResult).reason).toMatchObject({
          code: expect.stringMatching(/^(APPROVER_ROLE_REQUIRED|ENTRY_NOT_DRAFT)$/),
        });
        expect(row.status).toBe("draft");
      }
      // Invariant in every interleaving: nothing above the threshold is posted without an approver.
      if (row.status === "posted")
        expect(Number(row.total) * 100).toBeLessThanOrEqual(THRESHOLD_FILS);
    }
    expect(outcomes.size).toBeGreaterThan(0);
  });
});
