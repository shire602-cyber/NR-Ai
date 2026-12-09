/**
 * T-577: an email-intake receipt is attributed to the firm user, never to the
 * client_email_sources.id (a uuid that is not in users, so the insert broke the
 * receipts.uploaded_by foreign key).
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("[T-577] email intake uploadedBy is the firm user", () => {
  it("a receipt created by ingestRawMessages has uploaded_by = the mapping's firm_id", async () => {
    const poller = await import("../../server/services/email-intake-poller.service");
    const mapping = await import("../../server/services/email-intake-mapping.service");
    const t = await h.createTenant({ name: "T577" });
    const sender = "t577@client.test";
    await h.sql(
      `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, require_dkim_pass, created_by)
       VALUES ($1, $2, $3, 'active', false, $2)`,
      [t.company.id, t.user.id, sender]
    );
    await h.sql("UPDATE companies SET company_type = 'client' WHERE id = $1", [t.company.id]);
    const refs = await mapping.listFirmActiveSourceRefs({ firmId: t.user.id, isNr: true });
    expect(refs).toHaveLength(1);
    expect(refs[0].firmId).toBe(t.user.id);

    const summary = await poller.ingestRawMessages({
      raw: [
        {
          providerMessageId: "t577-m1",
          fromHeader: sender,
          subject: "Receipt",
          receivedAt: new Date(),
          dkimPass: true,
          attachments: [
            { filename: "r.pdf", mimeType: "application/pdf", content: Buffer.from("t577 bytes") },
          ],
        },
      ],
      refs,
      deps: {
        autopilot: (await import("../../server/services/receipt-autopilot.service")).runAutopilot,
        extract: async () => ({
          merchant: "Shop",
          amount: 10,
          vatAmount: 0.5,
          total: 10.5,
          currency: "AED",
          date: "2026-01-02",
        }),
      },
    });
    expect(summary.receiptsCreated).toBe(1);

    const rows = await h.sql<{ uploaded_by: string }>(
      "SELECT uploaded_by FROM receipts WHERE company_id = $1",
      [t.company.id]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].uploaded_by).toBe(t.user.id);
  });
});
