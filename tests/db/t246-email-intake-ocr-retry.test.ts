/**
 * T-246: a failed OCR must not poison the attachment's content hash.
 *
 * email_intake_documents is unique on (company_id, sha256) and the old dedupe counted every stored
 * hash, so an attachment whose OCR failed was rejected as a duplicate when it came again. Now
 *   - a failed row is reset to pending and processed again (a second row cannot exist);
 *   - a successful one is still deduped;
 *   - a message with some failed attachments ends partially_processed;
 *   - an AI quota error leaves the document pending, never error.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

type Svc = typeof import("../../server/services/email-intake-poller.service");

const att = (name: string, body: string) => ({
  filename: name,
  mimeType: "application/pdf",
  content: Buffer.from(body),
});

async function setup(label: string) {
  const t = await h.createTenant({ name: label });
  const sender = `${label.toLowerCase()}@client.test`;
  const [src] = await h.sql<{ id: string }>(
    `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
     VALUES ($1, $2, $3, 'active', $2) RETURNING id`,
    [t.company.id, t.user.id, sender]
  );
  const refs = [
    {
      id: src.id,
      companyId: t.company.id,
      firmId: t.user.id,
      senderEmail: sender,
      status: "active" as const,
      requireDkimPass: false,
    },
  ];
  const msg = (id: string, attachments: ReturnType<typeof att>[]) => ({
    providerMessageId: `${label}-${id}`,
    fromHeader: sender,
    subject: "Docs",
    receivedAt: new Date(),
    dkimPass: true,
    attachments,
  });
  return { t, refs, msg };
}

const ocr = {
  merchant: "Shop",
  amount: 10,
  vatAmount: 0.5,
  total: 10.5,
  currency: "AED",
  date: "2026-01-02",
};
const okDeps = {
  extract: async () => ocr,
  autopilot: async () => ({ receiptId: null, autoPosted: false, queuedForReview: true }) as any,
};
const failingDeps = {
  extract: async () => {
    throw new Error("provider down");
  },
  autopilot: okDeps.autopilot,
};

const docs = (companyId: string) =>
  h.sql<{ id: string; ocr_status: string; message_id: string; filename: string }>(
    "SELECT id, ocr_status, message_id, filename FROM email_intake_documents WHERE company_id = $1 ORDER BY filename",
    [companyId]
  );
const messageStatus = (companyId: string, providerMessageId: string) =>
  h
    .sql<{
      status: string;
    }>(
      "SELECT status FROM email_intake_messages WHERE company_id = $1 AND provider_message_id = $2",
      [companyId, providerMessageId]
    )
    .then((r) => r[0]?.status);

describe("[T-246] email intake retries failed OCR", () => {
  it("(a) an OCR failure, then the same attachment again, is processed not rejected", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { t, refs, msg } = await setup("T246a");
    const file = att("invoice-a.pdf", "same bytes a");

    const first = await ingestRawMessages({
      raw: [msg("m1", [file])],
      refs,
      deps: failingDeps,
    });
    expect(first.receiptsCreated).toBe(0);
    expect((await docs(t.company.id)).map((d) => d.ocr_status)).toEqual(["error"]);

    const second = await ingestRawMessages({ raw: [msg("m2", [file])], refs, deps: okDeps });
    expect(second.duplicatesSkipped).toBe(0);
    expect(second.receiptsCreated).toBe(1);
    const rows = await docs(t.company.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].ocr_status).toBe("processed");
    // The reused row now belongs to the newer message.
    const [m2] = await h.sql<{ id: string }>(
      "SELECT id FROM email_intake_messages WHERE company_id = $1 AND provider_message_id = $2",
      [t.company.id, "T246a-m2"]
    );
    expect(rows[0].message_id).toBe(m2.id);
  });

  it("(b) two attachments with one failure leave the message partially_processed", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { t, refs, msg } = await setup("T246b");
    let calls = 0;
    const deps = {
      ...okDeps,
      extract: async () => {
        calls++;
        if (calls === 2) throw new Error("provider down");
        return ocr;
      },
    };
    await ingestRawMessages({
      raw: [msg("m1", [att("one.pdf", "bytes one"), att("two.pdf", "bytes two")])],
      refs,
      deps,
    });
    expect((await docs(t.company.id)).map((d) => d.ocr_status)).toEqual(["processed", "error"]);
    expect(await messageStatus(t.company.id, "T246b-m1")).toBe("partially_processed");
  });

  it("(c) an AI quota error leaves the document pending, not failed", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { AiQuotaExceededError } = await import("../../server/services/ai/usage-meter");
    const { t, refs, msg } = await setup("T246c");
    const deps = {
      ...okDeps,
      extract: async () => {
        throw new AiQuotaExceededError("cap", {
          tokens: 1,
          costUsd: 1,
          tokenCap: 1,
          costCapUsd: 1,
        });
      },
    };
    await ingestRawMessages({ raw: [msg("m1", [att("q.pdf", "quota bytes")])], refs, deps });
    expect((await docs(t.company.id)).map((d) => d.ocr_status)).toEqual(["pending"]);
    expect(await messageStatus(t.company.id, "T246c-m1")).not.toBe("done");
  });

  it("(d) a successful document sent again is still deduped", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { t, refs, msg } = await setup("T246d");
    const file = att("invoice-d.pdf", "same bytes d");
    const first = await ingestRawMessages({ raw: [msg("m1", [file])], refs, deps: okDeps });
    expect(first.receiptsCreated).toBe(1);

    const second = await ingestRawMessages({ raw: [msg("m2", [file])], refs, deps: okDeps });
    expect(second.duplicatesSkipped).toBe(1);
    expect(second.receiptsCreated).toBe(0);
    expect(second.messagesIngested).toBe(1);
    expect(await docs(t.company.id)).toHaveLength(1);
    expect(await messageStatus(t.company.id, "T246d-m2")).toBe("done");
  });

  it("(e) [T-260] a pending document older than 24h is reused and processed on re-send", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { t, refs, msg } = await setup("T260e");
    const file = att("stale.pdf", "stale pending bytes");
    const quota = {
      ...okDeps,
      extract: async () => {
        const { AiQuotaExceededError } = await import("../../server/services/ai/usage-meter");
        throw new AiQuotaExceededError("cap", {
          tokens: 1,
          costUsd: 1,
          tokenCap: 1,
          costCapUsd: 1,
        });
      },
    };
    await ingestRawMessages({ raw: [msg("m1", [file])], refs, deps: quota });
    const [before] = await docs(t.company.id);
    expect(before.ocr_status).toBe("pending");
    await h.sql(
      "UPDATE email_intake_documents SET created_at = now() - interval '25 hours' WHERE id = $1",
      [before.id]
    );

    const second = await ingestRawMessages({ raw: [msg("m2", [file])], refs, deps: okDeps });
    expect(second.duplicatesSkipped).toBe(0);
    expect(second.receiptsCreated).toBe(1);
    const after = await docs(t.company.id);
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(before.id);
    expect(after[0].ocr_status).not.toBe("pending");
  });

  it("(f) [T-260] a pending document younger than 24h still dedupes", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { t, refs, msg } = await setup("T260f");
    const file = att("fresh.pdf", "fresh pending bytes");
    const quota = {
      ...okDeps,
      extract: async () => {
        const { AiQuotaExceededError } = await import("../../server/services/ai/usage-meter");
        throw new AiQuotaExceededError("cap", {
          tokens: 1,
          costUsd: 1,
          tokenCap: 1,
          costCapUsd: 1,
        });
      },
    };
    await ingestRawMessages({ raw: [msg("m1", [file])], refs, deps: quota });
    const second = await ingestRawMessages({ raw: [msg("m2", [file])], refs, deps: okDeps });
    expect(second.duplicatesSkipped).toBe(1);
    expect(second.receiptsCreated).toBe(0);
    expect((await docs(t.company.id)).map((d) => d.ocr_status)).toEqual(["pending"]);
  });
});
