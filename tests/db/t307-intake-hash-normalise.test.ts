/**
 * T-307: email intake hashes the same normalised bytes as the upload and manual autopilot paths
 * (image metadata stripped), so one photo emailed and also submitted by hand is one receipt.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const MERCHANT = "Acme Stationers";

/** JPEG with an APP1 Exif segment (GPS text + Orientation) and a valid SOF so it passes inspectUpload. */
function jpegWithExif(): Buffer {
  const tiffHeader = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
  const ifd = Buffer.alloc(18);
  ifd.writeUInt16BE(1, 0);
  ifd.writeUInt16BE(0x0112, 2);
  ifd.writeUInt16BE(3, 4);
  ifd.writeUInt32BE(1, 6);
  ifd.writeUInt16BE(6, 10);
  const payload = Buffer.concat([
    Buffer.from("Exif\0\0", "latin1"),
    tiffHeader,
    ifd,
    Buffer.from("GPSLatitude:25.2048N", "latin1"),
  ]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.alloc(2), payload]);
  app1.writeUInt16BE(payload.length + 2, 2);
  const sof = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x20, 0x01, 0x01, 0x11, 0x00,
  ]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x04, 0x00, 0x00, 0xaa, 0xbb, 0xff, 0xd9]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, sos]);
}

async function autopilotTenant(): Promise<Tenant> {
  const t = await h.createTenant();
  await h.sql(`UPDATE companies SET classifier_config = $2::jsonb WHERE id = $1`, [
    t.company.id,
    JSON.stringify({ mode: "hybrid", accuracyThreshold: 0.8, autopilotEnabled: true }),
  ]);
  await h.sql(
    `UPDATE accounts SET name_en = 'Office Supplies' WHERE company_id = $1 AND code = $2`,
    [t.company.id, "5000"]
  );
  const expense = await accountByCode(t, "5000");
  await h.sql(
    `INSERT INTO ai_company_rules
       (company_id, merchant_pattern, account_id, times_applied, times_accepted, confidence, is_active)
     VALUES ($1, $2, $3, 10, 10, 0.95, true)`,
    [t.company.id, MERCHANT, expense.id]
  );
  return t;
}

const today = () => new Date().toISOString().slice(0, 10);
// The manual route takes no supplier TRN, so VAT 0 (that one auto-posts).
const ocr = { merchant: MERCHANT, amount: 100, vatAmount: 0, total: 100, currency: "AED" };

async function mkSource(t: Tenant, sender: string) {
  const [src] = await h.sql<{ id: string }>(
    `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
     VALUES ($1, $2, $3, 'active', $2) RETURNING id`,
    [t.company.id, t.user.id, sender]
  );
  return {
    id: src.id,
    companyId: t.company.id,
    firmId: t.user.id,
    senderEmail: sender,
    status: "active" as const,
    requireDkimPass: false,
  };
}

async function emailIt(
  t: Tenant,
  jpeg: Buffer,
  id: string,
  existing?: Awaited<ReturnType<typeof mkSource>>
) {
  const { ingestRawMessages } = await import("../../server/services/email-intake-poller.service");
  const { runAutopilot } = await import("../../server/services/receipt-autopilot.service");
  const sender = `${id.toLowerCase()}@client.test`;
  const refs = [existing ?? (await mkSource(t, sender))];
  return ingestRawMessages({
    raw: [
      {
        providerMessageId: id,
        fromHeader: refs[0].senderEmail,
        subject: "Receipt",
        receivedAt: new Date(),
        dkimPass: true,
        attachments: [{ filename: "r.jpg", mimeType: "image/jpeg", content: jpeg }],
      },
    ] as never,
    refs,
    deps: { extract: async () => ({ ...ocr, date: today() }), autopilot: runAutopilot } as never,
    uploadedBy: t.user.id,
  });
}

const manualBody = (t: Tenant, jpeg: Buffer) => ({
  companyId: t.company.id,
  ocr: {
    ...ocr,
    date: today(),
    imageData: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
  },
});

const postedEntries = async (companyId: string) =>
  Number(
    (
      await h.sql<{ n: string }>(
        "SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = 'receipt'",
        [companyId]
      )
    )[0].n
  );

const receiptsOf = (companyId: string) =>
  h.sql<{ id: string; content_sha256: string }>(
    "SELECT id, content_sha256 FROM receipts WHERE company_id = $1",
    [companyId]
  );

describe("[T-307] email intake and manual upload share one content hash", () => {
  it("email first, then manual: one receipt, manual reports already existing", async () => {
    const t = await autopilotTenant();
    const jpeg = jpegWithExif();
    const summary = await emailIt(t, jpeg, "T307A");
    expect(summary.receiptsCreated).toBe(1);

    const res = await t.as.post("/api/ai/autopilot/process", manualBody(t, jpeg));
    expect(res.status, res.text).toBe(200);
    expect(res.body.alreadyExisted).toBe(true);
    expect(res.body.code).toBe("RECEIPT_ALREADY_CAPTURED");
    expect(await receiptsOf(t.company.id)).toHaveLength(1);
    expect(await postedEntries(t.company.id)).toBe(1);
  });

  it("manual first, then email: one receipt, email creates none", async () => {
    const t = await autopilotTenant();
    const jpeg = jpegWithExif();
    const res = await t.as.post("/api/ai/autopilot/process", manualBody(t, jpeg));
    expect(res.status, res.text).toBe(200);
    expect(res.body.alreadyExisted).toBeFalsy();

    const summary = await emailIt(t, jpeg, "T307B");
    expect(summary.receiptsCreated).toBe(0);
    expect(await receiptsOf(t.company.id)).toHaveLength(1);
    expect(await postedEntries(t.company.id)).toBe(1);
  });

  // Rows written before this change hold the raw-bytes hash.
  async function seedLegacy(
    t: Tenant,
    jpeg: Buffer,
    opts: { messageId: string; messageStatus: string; docStatus?: string }
  ) {
    const raw = createHash("sha256").update(jpeg).digest("hex");
    const ref = await mkSource(t, `${opts.messageId.toLowerCase()}@client.test`);
    const [rcpt] = await h.sql<{ id: string }>(
      `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, uploaded_by, content_sha256)
       VALUES ($1, $2, now(), 100, 0, 'AED', $3, $4) RETURNING id`,
      [t.company.id, MERCHANT, t.user.id, raw]
    );
    let docId: string | null = null;
    if (opts.docStatus) {
      const [msg] = await h.sql<{ id: string }>(
        `INSERT INTO email_intake_messages (company_id, source_id, provider_message_id, from_email, received_at, status)
         VALUES ($1, $2, $3, $4, now(), $5) RETURNING id`,
        [t.company.id, ref.id, opts.messageId, ref.senderEmail, opts.messageStatus]
      );
      const [doc] = await h.sql<{ id: string }>(
        `INSERT INTO email_intake_documents (message_id, company_id, filename, sha256, ocr_status, receipt_id, created_at)
         VALUES ($1, $2, 'r.jpg', $3, $4, $5, now() - interval '1 hour') RETURNING id`,
        [msg.id, t.company.id, raw, opts.docStatus, opts.docStatus === "processed" ? rcpt.id : null]
      );
      docId = doc.id;
    }
    return { ref, receiptId: rcpt.id, docId };
  }
  const docsOf = (companyId: string) =>
    h.sql<{ id: string; receipt_id: string | null }>(
      "SELECT id, receipt_id FROM email_intake_documents WHERE company_id = $1",
      [companyId]
    );

  it("legacy raw-hash doc + receipt: the same photo under a new message id adds nothing", async () => {
    const t = await autopilotTenant();
    const jpeg = jpegWithExif();
    const seed = await seedLegacy(t, jpeg, {
      messageId: "T307-OLD",
      messageStatus: "done",
      docStatus: "processed",
    });
    const summary = await emailIt(t, jpeg, "T307C", seed.ref);
    expect(summary.receiptsCreated).toBe(0);
    expect(await receiptsOf(t.company.id)).toHaveLength(1);
    expect(await docsOf(t.company.id)).toHaveLength(1);
    expect(await postedEntries(t.company.id)).toBe(0);
  });

  it("legacy raw-hash receipt without a doc: a new message links it and creates no receipt", async () => {
    const t = await autopilotTenant();
    const jpeg = jpegWithExif();
    const seed = await seedLegacy(t, jpeg, { messageId: "T307-NODOC", messageStatus: "done" });
    const summary = await emailIt(t, jpeg, "T307D", seed.ref);
    expect(summary.receiptsCreated).toBe(0);
    expect(await receiptsOf(t.company.id)).toHaveLength(1);
    const docs = await docsOf(t.company.id);
    expect(docs).toHaveLength(1);
    expect(docs[0].receipt_id).toBe(seed.receiptId);
    expect(await postedEntries(t.company.id)).toBe(0);
  });

  it("legacy raw-hash doc left in error: the resumed message links the receipt and creates none", async () => {
    const t = await autopilotTenant();
    const jpeg = jpegWithExif();
    const seed = await seedLegacy(t, jpeg, {
      messageId: "T307E",
      messageStatus: "partially_processed",
      docStatus: "error",
    });
    await emailIt(t, jpeg, "T307E", seed.ref);
    expect(await receiptsOf(t.company.id)).toHaveLength(1);
    const docs = await docsOf(t.company.id);
    expect(docs).toHaveLength(1);
    expect(docs[0].receipt_id).toBe(seed.receiptId);
    expect(await postedEntries(t.company.id)).toBe(0);
  });

  it("legacy raw-hash doc in error: a new message id reuses the stored row and creates no receipt", async () => {
    const t = await autopilotTenant();
    const jpeg = jpegWithExif();
    const seed = await seedLegacy(t, jpeg, {
      messageId: "T307F-OLD",
      messageStatus: "error",
      docStatus: "error",
    });
    await emailIt(t, jpeg, "T307F", seed.ref);
    expect(await receiptsOf(t.company.id)).toHaveLength(1);
    const docs = await docsOf(t.company.id);
    expect(docs).toHaveLength(1);
    expect(docs[0].id).toBe(seed.docId);
    expect(docs[0].receipt_id).toBe(seed.receiptId);
    expect(await postedEntries(t.company.id)).toBe(0);
  });
});
