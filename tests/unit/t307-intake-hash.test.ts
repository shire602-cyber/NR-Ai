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

function pngWithMetadata(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("tEXt", Buffer.from("Author\0Alice")),
    chunk("eXIf", Buffer.from("MM\0*GPS")),
    chunk("IDAT", Buffer.from([1, 2, 3])),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function webpWithExif(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, "latin1");
    h.writeUInt32LE(data.length, 4);
    return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x08; // EXIF flag
  vp8x.writeUIntLE(15, 4, 3);
  vp8x.writeUIntLE(15, 7, 3);
  const body = Buffer.concat([
    Buffer.from("WEBP", "latin1"),
    chunk("VP8X", vp8x),
    chunk("EXIF", Buffer.from("Exif\0\0GPS")),
    chunk("VP8 ", Buffer.alloc(14)),
  ]);
  const header = Buffer.alloc(8);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

const source = {
  id: "s1",
  companyId: "c1",
  firmId: "u1",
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
    expect(att.legacySha256).toBe(hashAttachment(jpeg));
  });

  it.each([
    ["PNG (tEXt/eXIf)", pngWithMetadata(), "r.png", "image/png"],
    ["WebP (EXIF + VP8X)", webpWithExif(), "r.webp", "image/webp"],
  ])("%s hashes and stores the same bytes as inspectUpload", async (_n, buf, name, mime) => {
    const att = normalise(buf, name, mime);
    const inspected = await inspectUpload(buf.toString("base64"), { scanner: null });
    expect(att.sha256).toBe(inspected.sha256);
    expect(att.content.equals(inspected.buffer)).toBe(true);
    expect(att.legacySha256).toBe(hashAttachment(buf));
  });

  it("a GIF passes through unchanged with no legacy hash", () => {
    const gif = Buffer.alloc(20);
    gif.write("GIF89a", 0, "latin1");
    gif.writeUInt16LE(3, 6);
    gif.writeUInt16LE(2, 8);
    const att = normalise(gif, "r.gif", "image/gif");
    expect(att.content.equals(gif)).toBe(true);
    expect(att.sha256).toBe(hashAttachment(gif));
    expect(att.legacySha256).toBeUndefined();
  });

  it("a JPEG whose metadata cannot be stripped keeps its raw bytes and hash", () => {
    const bad = jpegWithExif();
    // Point the EXIF IFD offset far past the end so jpegOrientation throws.
    const at = bad.indexOf(Buffer.from("Exif\0\0", "latin1")) + 6 + 4;
    bad.writeUInt32BE(0x00ffffff, at);
    const att = normalise(bad, "r.jpg", "image/jpeg");
    expect(att.content.equals(bad)).toBe(true);
    expect(att.sha256).toBe(hashAttachment(bad));
    expect(att.legacySha256).toBeUndefined();
  });

  it("a PDF keeps its raw bytes and hash", () => {
    const pdf = Buffer.from("%PDF-1.4 body");
    const att = normalise(pdf, "r.pdf", "application/pdf");
    expect(att.sha256).toBe(createHash("sha256").update(pdf).digest("hex"));
    expect(att.content.equals(pdf)).toBe(true);
  });
});
