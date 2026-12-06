/**
 * T-293: email intake ingest resumes after a partial failure.
 *
 * Before: any error (not only a unique violation) was logged as "already ingested". A DB error after
 * the message row existed left it `received` with documents missing, and the provider's retry hit
 * uq_email_intake_messages_provider_msg and was swallowed. An id-less webhook payload also got a
 * random UUID, so a retry created a second message.
 *
 *   (a) storage fails mid-message -> status `error`, messagesFailed counted; the same payload again
 *       stores every document exactly once, ends `done`, and creates no duplicate receipt.
 *   (b) an attachment whose OCR failed on the first delivery is processed again on the same row.
 *   (c) a message that already finished is skipped on re-delivery.
 *   (d) an id-less payload delivered twice produces one message.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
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
    receivedAt: new Date("2026-01-02T10:00:00Z"),
    dkimPass: true,
    attachments,
  });
  return { t, sender, refs, msg };
}

const ocr = {
  merchant: "Shop",
  amount: 10,
  vatAmount: 0.5,
  total: 10.5,
  currency: "AED",
  date: "2026-01-02",
};
function countingDeps() {
  const state = { autopilotCalls: 0 };
  return {
    state,
    deps: {
      extract: async () => ocr,
      autopilot: async () => {
        state.autopilotCalls++;
        return { receiptId: null, autoPosted: false, queuedForReview: true } as any;
      },
    },
  };
}

/** Autopilot stand-in that really creates the receipt row (carrying the content hash). */
function receiptDeps(companyId: string, userId: string) {
  const state = { autopilotCalls: 0 };
  return {
    state,
    deps: {
      extract: async () => ocr,
      autopilot: async (_c: string, _u: string, o: any) => {
        state.autopilotCalls++;
        const { storage } = await import("../../server/storage");
        const r = await storage.createReceipt({
          companyId,
          merchant: "Shop",
          date: new Date("2026-01-02"),
          amount: 10,
          vatAmount: 0.5,
          currency: "AED",
          uploadedBy: userId,
          posted: false,
          contentSha256: o.contentSha256 ?? null,
        } as any);
        return { receiptId: r.id, autoPosted: false, queuedForReview: true } as any;
      },
    },
  };
}
const receiptCount = (companyId: string) =>
  h
    .sql<{
      n: string;
    }>("SELECT count(*)::text AS n FROM receipts WHERE company_id = $1", [companyId])
    .then((r) => Number(r[0].n));

const docs = (companyId: string) =>
  h.sql<{ id: string; ocr_status: string; filename: string; message_id: string }>(
    "SELECT id, ocr_status, filename, message_id FROM email_intake_documents WHERE company_id = $1 ORDER BY filename",
    [companyId]
  );
const messages = (companyId: string) =>
  h.sql<{ id: string; status: string; provider_message_id: string; error: string | null }>(
    "SELECT id, status, provider_message_id, error FROM email_intake_messages WHERE company_id = $1",
    [companyId]
  );

afterEach(() => {
  vi.restoreAllMocks();
});

describe("[T-293] email intake resumes after a partial failure", () => {
  it("(a) a storage failure after the message insert is resumed by the re-delivery", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { storage } = await import("../../server/storage");
    const { t, refs, msg } = await setup("T293a");
    const payload = msg("m1", [att("one.pdf", "bytes one"), att("two.pdf", "bytes two")]);
    const { deps, state } = countingDeps();

    // The message row and the first document are written; the second document insert fails.
    const original = storage.createEmailIntakeDocument.bind(storage);
    let inserts = 0;
    vi.spyOn(storage, "createEmailIntakeDocument").mockImplementation(async (data) => {
      inserts++;
      if (inserts === 2) throw new Error("connection reset");
      return original(data);
    });

    const first = await ingestRawMessages({ raw: [payload], refs, deps });
    expect(first.messagesFailed).toBe(1);
    expect(first.messagesIngested).toBe(0);
    const afterFail = await messages(t.company.id);
    expect(afterFail).toHaveLength(1);
    expect(afterFail[0].status).toBe("error");
    // a short code, never the raw driver message
    expect(afterFail[0].error).toBe("INTAKE_FAILED");
    expect(await docs(t.company.id)).toHaveLength(1);

    vi.restoreAllMocks();
    const second = await ingestRawMessages({ raw: [payload], refs, deps });
    expect(second.messagesFailed).toBe(0);
    expect(second.messagesIngested).toBe(1);

    const rows = await docs(t.company.id);
    expect(rows.map((r) => r.filename)).toEqual(["one.pdf", "two.pdf"]);
    expect(rows.map((r) => r.ocr_status)).toEqual(["processed", "processed"]);
    const msgs = await messages(t.company.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].status).toBe("done");
    expect(rows.every((r) => r.message_id === msgs[0].id)).toBe(true);
    // one autopilot run per document across both deliveries: no duplicate receipt
    expect(state.autopilotCalls).toBe(2);
  });

  it("(b) an attachment whose OCR failed is processed again on the same row", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { t, refs, msg } = await setup("T293b");
    const payload = msg("m1", [att("only.pdf", "only bytes")]);
    const failing = {
      extract: async () => {
        throw new Error("provider down");
      },
      autopilot: countingDeps().deps.autopilot,
    };
    const first = await ingestRawMessages({ raw: [payload], refs, deps: failing });
    expect(first.messagesFailed).toBe(0);
    const [before] = await docs(t.company.id);
    expect(before.ocr_status).toBe("error");
    expect((await messages(t.company.id))[0].status).toBe("error");

    const { deps, state } = countingDeps();
    const second = await ingestRawMessages({ raw: [payload], refs, deps });
    expect(second.documentsStored).toBe(0);
    const rows = await docs(t.company.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(before.id);
    expect(rows[0].ocr_status).toBe("processed");
    expect((await messages(t.company.id))[0].status).toBe("done");
    expect(state.autopilotCalls).toBe(1);
  });

  it("(c) a finished message is skipped on re-delivery", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { t, refs, msg } = await setup("T293c");
    const payload = msg("m1", [att("done.pdf", "done bytes")]);
    const { deps, state } = countingDeps();
    await ingestRawMessages({ raw: [payload], refs, deps });
    const again = await ingestRawMessages({ raw: [payload], refs, deps });
    expect(again.messagesIgnored).toBe(1);
    expect(again.messagesIngested).toBe(0);
    expect(again.messagesFailed).toBe(0);
    expect(await messages(t.company.id)).toHaveLength(1);
    expect(await docs(t.company.id)).toHaveLength(1);
    expect(state.autopilotCalls).toBe(1);
  });

  it("(d) an id-less payload sent twice produces one message", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { parseInboundEmail } = await import("../../server/services/email-intake-webhook");
    const { t, sender, refs } = await setup("T293d");
    const body = {
      from: sender,
      subject: "No id",
      timestamp: "2026-01-02T10:00:00Z",
      dkim: "pass",
      attachments: [
        {
          filename: "idless.pdf",
          contentType: "application/pdf",
          content: Buffer.from("idless bytes").toString("base64"),
        },
      ],
    };
    const { deps, state } = countingDeps();
    await ingestRawMessages({ raw: parseInboundEmail(body), refs, deps });
    const again = await ingestRawMessages({ raw: parseInboundEmail(body), refs, deps });
    expect(again.messagesIgnored).toBe(1);
    expect(await messages(t.company.id)).toHaveLength(1);
    expect(await docs(t.company.id)).toHaveLength(1);
    expect(state.autopilotCalls).toBe(1);
  });
  it("(e) a re-delivery while the first run is still in OCR does not run the autopilot twice", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { t, refs, msg } = await setup("T293e");
    const payload = msg("m1", [att("slow.pdf", "slow bytes")]);
    const { deps, state } = receiptDeps(t.company.id, t.user.id);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inOcr = new Promise<void>((r) => (entered = r));
    const slow = {
      ...deps,
      extract: async () => {
        entered();
        await gate;
        return ocr;
      },
    };

    const first = ingestRawMessages({ raw: [payload], refs, deps: slow });
    await inOcr; // first delivery owns the pending document and is inside OCR
    const second = await ingestRawMessages({ raw: [payload], refs, deps });
    expect(second.messagesDeferred).toBe(1);
    expect(second.messagesIgnored).toBe(0);
    expect(second.messagesIngested).toBe(0);
    expect(state.autopilotCalls).toBe(0);

    release();
    const firstSummary = await first;
    expect(firstSummary.messagesIngested).toBe(1);
    expect(state.autopilotCalls).toBe(1);
    expect(await receiptCount(t.company.id)).toBe(1);
    const msgs = await messages(t.company.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].status).toBe("done");
    expect((await docs(t.company.id)).map((d) => d.ocr_status)).toEqual(["processed"]);
  });

  it("(f) a failure after the autopilot is resumed without a second receipt", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { storage } = await import("../../server/storage");
    const { t, refs, msg } = await setup("T293f");
    const payload = msg("m1", [att("after.pdf", "after bytes")]);
    const { deps, state } = receiptDeps(t.company.id, t.user.id);

    const original = storage.updateEmailIntakeDocument.bind(storage);
    vi.spyOn(storage, "updateEmailIntakeDocument").mockImplementation(async (id, patch) => {
      if (patch.ocrStatus === "processed") throw new Error("connection reset");
      return original(id, patch);
    });
    await ingestRawMessages({ raw: [payload], refs, deps });
    expect(state.autopilotCalls).toBe(1);
    expect(await receiptCount(t.company.id)).toBe(1);
    expect((await docs(t.company.id)).map((d) => d.ocr_status)).toEqual(["error"]);

    vi.restoreAllMocks();
    await ingestRawMessages({ raw: [payload], refs, deps });
    expect(state.autopilotCalls).toBe(1);
    expect(await receiptCount(t.company.id)).toBe(1);
    const rows = await h.sql<{ ocr_status: string; receipt_id: string | null }>(
      "SELECT ocr_status, receipt_id FROM email_intake_documents WHERE company_id = $1",
      [t.company.id]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].ocr_status).toBe("processed");
    expect(rows[0].receipt_id).not.toBeNull();
    expect((await messages(t.company.id))[0].status).toBe("done");
  });

  it("(g) an oversized attachment is rejected for good, not counted as a retryable failure", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { MAX_UPLOAD_BYTES } = await import("../../shared/upload-limits");
    const { t, refs, msg } = await setup("T293g");
    const { deps, state } = countingDeps();
    const big = {
      filename: "big.pdf",
      mimeType: "application/pdf",
      content: Buffer.alloc(MAX_UPLOAD_BYTES + 1),
    };
    const out = await ingestRawMessages({ raw: [msg("m1", [big as any])], refs, deps });
    expect(out.messagesRejected).toBe(1);
    expect(out.messagesFailed).toBe(0); // the webhook answers 500 only when this is > 0
    expect(state.autopilotCalls).toBe(0);
    expect(await messages(t.company.id)).toHaveLength(0);
  });
  it("(h) a document left fresh pending is deferred, then completed once the lease has passed", async () => {
    const { ingestRawMessages } =
      (await import("../../server/services/email-intake-poller.service")) as Svc;
    const { AiQuotaExceededError } = await import("../../server/services/ai/usage-meter");
    const { t, refs, msg } = await setup("T293h");
    const payload = msg("m1", [att("stuck.pdf", "stuck bytes")]);
    // A first run that stopped with the document pending (no other run is alive).
    const stopped = {
      extract: async () => {
        throw new AiQuotaExceededError("cap", {
          tokens: 1,
          costUsd: 1,
          tokenCap: 1,
          costCapUsd: 1,
        });
      },
      autopilot: countingDeps().deps.autopilot,
    };
    await ingestRawMessages({ raw: [payload], refs, deps: stopped });
    expect((await docs(t.company.id)).map((d) => d.ocr_status)).toEqual(["pending"]);

    const { deps, state } = receiptDeps(t.company.id, t.user.id);
    const within = await ingestRawMessages({ raw: [payload], refs, deps });
    expect(within.messagesDeferred).toBe(1);
    expect(within.messagesIngested).toBe(0);
    expect(state.autopilotCalls).toBe(0);

    await h.sql(
      "UPDATE email_intake_documents SET created_at = now() - interval '20 minutes' WHERE company_id = $1",
      [t.company.id]
    );
    const after = await ingestRawMessages({ raw: [payload], refs, deps });
    expect(after.messagesDeferred).toBe(0);
    expect(after.messagesIngested).toBe(1);
    expect(state.autopilotCalls).toBe(1);
    expect(await receiptCount(t.company.id)).toBe(1);
    expect((await messages(t.company.id))[0].status).toBe("done");
    expect((await docs(t.company.id)).map((d) => d.ocr_status)).toEqual(["processed"]);
  });
});
