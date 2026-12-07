import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getObject = vi.hoisted(() => vi.fn());

vi.mock("../../server/services/fileStorage", () => ({
  VAT_EVIDENCE_PREFIX: "vat-workpapers",
  getObject,
}));

import { readUploadZipEntry } from "../../server/services/evidence-center.service";

const line = {
  id: "line-1",
  sourceType: "vat_workpaper_row",
  sourceId: "row-1",
  label: "Row",
  status: "ok",
  documentStatus: "ok",
} as never;

function read(uploadReference: string | null, objectPrefixes?: readonly string[]) {
  return readUploadZipEntry({
    line,
    folder: "attachments/test",
    fileName: "evidence.pdf",
    uploadReference,
    usedPaths: new Set<string>(),
    objectPrefixes,
  });
}

describe("evidence pack reads attachments through fileStorage", () => {
  let cwd: string;
  let tmp: string;

  beforeEach(async () => {
    getObject.mockReset();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "evidence-"));
    cwd = process.cwd();
    vi.spyOn(process, "cwd").mockReturnValue(tmp);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true });
    void cwd;
  });

  it("gets vat-workpapers keys from getObject, restricted to that prefix", async () => {
    getObject.mockResolvedValue({
      buffer: Buffer.from("vat-bytes"),
      contentType: "application/pdf",
    });
    const result = await read("vat-workpapers/abc.pdf", ["vat-workpapers"]);
    expect(getObject).toHaveBeenCalledWith("vat-workpapers/abc.pdf", ["vat-workpapers"]);
    expect(result.entry?.data.toString()).toBe("vat-bytes");
    expect(result.manifest.included).toBe(true);
  });

  it("does not read another source's prefix from the object store", async () => {
    const result = await read("receipts/x.jpg", ["vat-workpapers"]);
    expect(getObject).not.toHaveBeenCalled();
    expect(result.entry).toBeNull();
  });

  it("lists a missing object as missing in the manifest instead of throwing", async () => {
    getObject.mockResolvedValue(null);
    const result = await read("vat-workpapers/gone.pdf", ["vat-workpapers"]);
    expect(result.entry).toBeNull();
    expect(result.manifest.included).toBe(false);
    expect(result.manifest.reason).toMatch(/missing/i);
  });

  it("treats a getObject throw as missing", async () => {
    getObject.mockRejectedValue(new Error("Invalid image path"));
    const result = await read("vat-workpapers/bad.pdf", ["vat-workpapers"]);
    expect(result.manifest.included).toBe(false);
  });

  it("reads legacy local uploads from disk without touching the object store", async () => {
    await fs.mkdir(path.join(tmp, "uploads", "legacy"), { recursive: true });
    await fs.writeFile(path.join(tmp, "uploads", "legacy", "old.pdf"), "disk-bytes");
    const result = await read("/uploads/legacy/old.pdf", ["vat-workpapers"]);
    expect(getObject).not.toHaveBeenCalled();
    expect(result.entry?.data.toString()).toBe("disk-bytes");
  });
});
