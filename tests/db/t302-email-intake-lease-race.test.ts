/**
 * T-302: two email-intake runs for the same attachment (the claim lease expired while the first was
 * still in OCR/autopilot, so a second worker re-claimed the message) must create one receipt.
 * Each used to check getReceiptIdByContentSha256 before the other had inserted.
 *
 *   (a) two concurrent runAutopilot calls on one (company, content hash): one receipt, both return it
 *   (b) the same hash in another company still gets its own receipt (tenancy)
 *   (c) two concurrent ingest runs on one message (lease expired in between): one receipt
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

const SHA = "a".repeat(64);
const ocr = {
  merchant: "Shop",
  amount: 10,
  vatAmount: 0.5,
  total: 10.5,
  currency: "AED",
  date: "2026-01-02",
};

const receiptsFor = (companyId: string, sha: string) =>
  h.sql<{ id: string }>("SELECT id FROM receipts WHERE company_id = $1 AND content_sha256 = $2", [
    companyId,
    sha,
  ]);

describe("[T-302] intake lease race creates one receipt per (company, content hash)", () => {
  it("(a)+(b) concurrent autopilot runs share one receipt; another company keeps its own", async () => {
    const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");
    const a = await h.createTenant({ name: "T302A" });
    const b = await h.createTenant({ name: "T302B" });
    const input = { ...ocr, contentSha256: SHA, reuseExistingByContentSha256: true };

    const results = await Promise.all([
      runAutopilot(a.company.id, a.user.id, input),
      runAutopilot(a.company.id, a.user.id, input),
    ]);
    const rowsA = await receiptsFor(a.company.id, SHA);
    expect(rowsA).toHaveLength(1);
    expect(results.map((r) => r.receiptId)).toEqual([rowsA[0].id, rowsA[0].id]);
    expect(results.filter((r) => r.alreadyExisted)).toHaveLength(1);

    const other = await runAutopilot(b.company.id, b.user.id, input);
    expect(other.alreadyExisted).toBeFalsy();
    const rowsB = await receiptsFor(b.company.id, SHA);
    expect(rowsB).toHaveLength(1);
    expect(rowsB[0].id).not.toBe(rowsA[0].id);
    // The tenant A receipt is untouched by tenant B's run.
    expect(await receiptsFor(a.company.id, SHA)).toHaveLength(1);
  });

  it("(c) two ingest runs on one message (lease expired in between) create one receipt", async () => {
    const { ingestRawMessages } = await import("../../server/services/email-intake-poller.service");
    const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");
    const { EMAIL_INTAKE_CLAIM_LEASE_MS } = await import("../../server/services/email-intake");
    const t = await h.createTenant({ name: "T302C" });
    const sender = "t302c@client.test";
    const [src] = await h.sql<{ id: string }>(
      `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
       VALUES ($1, $2, $3, 'active', $2) RETURNING id`,
      [t.company.id, t.user.id, sender]
    );
    const refs = [
      {
        id: src.id,
        companyId: t.company.id,
        senderEmail: sender,
        status: "active" as const,
        requireDkimPass: false,
      },
    ];
    const content = Buffer.from("t302 attachment bytes");
    const msg = () => ({
      providerMessageId: "T302C-1",
      fromHeader: sender,
      subject: "Docs",
      receivedAt: new Date("2026-01-02T10:00:00Z"),
      dkimPass: true,
      attachments: [{ filename: "a.pdf", mimeType: "application/pdf", content }],
    });
    // Both runs sit in OCR at the same time; the second gets in by expiring the first's lease.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered = 0;
    const deps = {
      extract: async () => {
        entered++;
        if (entered === 1) await gate;
        return ocr;
      },
      autopilot: runAutopilot,
    };
    const run = () =>
      ingestRawMessages({
        raw: [msg()] as never,
        refs,
        deps: deps as never,
        uploadedBy: t.user.id,
      });
    const first = run();
    // Wait until run 1 holds the claim and is inside OCR, then age its claim past the lease.
    for (let i = 0; i < 200 && entered === 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(entered).toBe(1);
    await h.sql(
      `UPDATE email_intake_documents SET created_at = now() - ($2 || ' milliseconds')::interval
        WHERE company_id = $1`,
      [t.company.id, String(EMAIL_INTAKE_CLAIM_LEASE_MS + 60_000)]
    );
    await run();
    release();
    const firstSummary = await first;
    expect(firstSummary.messagesIngested).toBe(1);

    const rows = await h.sql<{ n: string }>(
      "SELECT count(*)::text AS n FROM receipts WHERE company_id = $1",
      [t.company.id]
    );
    expect(Number(rows[0].n)).toBe(1);
  });
});
