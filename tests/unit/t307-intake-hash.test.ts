import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashAttachment, normalizeInboundMessage } from "../../server/services/email-intake";
import { inspectUpload } from "../../server/services/upload-guard";

// JPEG with an APP1 Exif segment; SOF gives it dimensions so inspectUpload accepts it.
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

const source = {
  id: "s1",
  companyId: "c1",
  senderEmail: "a@b.test",
  status: "active" as const,
  requireDkimPass: false,
};
const normalise = (content: Buffer, filename: string, mimeType: string) =>
  normalizeInboundMessage(
    {
      providerMessageId: "m1",
      fromHeader: "a@b.test",
      subject: "s",
      receivedAt: new Date(),
      dkimPass: true,
      attachments: [{ filename, mimeType, content }],
    } as never,
    source
  ).attachments[0];

describe("[T-307] intake content hash equals the upload-path hash", () => {
  it("an EXIF JPEG hashes like inspectUpload, and the stored bytes are stripped", async () => {
    const jpeg = jpegWithExif();
    const att = normalise(jpeg, "r.jpg", "image/jpeg");
    const inspected = await inspectUpload(jpeg.toString("base64"), { scanner: null });
    expect(att.sha256).toBe(inspected.sha256);
    expect(att.sha256).not.toBe(hashAttachment(jpeg));
    expect(att.content.equals(inspected.buffer)).toBe(true);
    expect(att.byteSize).toBe(inspected.size);
  });

  it("a PDF keeps its raw bytes and hash", () => {
    const pdf = Buffer.from("%PDF-1.4 body");
    const att = normalise(pdf, "r.pdf", "application/pdf");
    expect(att.sha256).toBe(createHash("sha256").update(pdf).digest("hex"));
    expect(att.content.equals(pdf)).toBe(true);
  });
});
