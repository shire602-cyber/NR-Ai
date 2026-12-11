/**
 * Zip-bomb guard for user-uploaded .xlsx files. ExcelJS inflates the whole archive into memory, so
 * the 2 MB compressed upload cap alone does not bound memory/CPU. This reads only the zip central
 * directory (no inflation) and rejects archives that are implausibly large when expanded.
 *
 * Declared sizes could be forged, but the inflater used by ExcelJS (JSZip) verifies the actual
 * uncompressed size against the header and throws on mismatch, so a lying header cannot widen
 * what is really inflated beyond what was declared here.
 */

export const XLSX_MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
export const XLSX_MAX_ENTRY_BYTES = 30 * 1024 * 1024;
export const XLSX_MAX_ENTRIES = 2000;
export const XLSX_MAX_COMPRESSION_RATIO = 200;
/** Ratio is only meaningful once the expanded size is non-trivial. */
const RATIO_FLOOR_BYTES = 1024 * 1024;

export class UnsafeArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeArchiveError";
  }
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;

export function assertSafeXlsxZip(bytes: Buffer): void {
  const fail = (why: string): never => {
    throw new UnsafeArchiveError(`Spreadsheet archive rejected: ${why}`);
  };
  // End-of-central-directory record: last 22..65557 bytes.
  let eocd = -1;
  const minPos = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (bytes.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) return fail("not a valid zip archive");
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return fail("zip64 archives are not supported");
  }
  if (entryCount > XLSX_MAX_ENTRIES) return fail(`too many entries (${entryCount})`);
  if (cdOffset + cdSize > bytes.length) return fail("corrupt central directory");

  let p = cdOffset;
  let total = 0;
  let compressed = 0;
  for (let n = 0; n < entryCount; n++) {
    if (p + 46 > bytes.length || bytes.readUInt32LE(p) !== CEN_SIG) {
      return fail("corrupt central directory");
    }
    const csize = bytes.readUInt32LE(p + 20);
    const usize = bytes.readUInt32LE(p + 24);
    if (csize === 0xffffffff || usize === 0xffffffff)
      return fail("zip64 entries are not supported");
    if (usize > XLSX_MAX_ENTRY_BYTES) return fail("an entry expands too large");
    total += usize;
    compressed += csize;
    if (total > XLSX_MAX_UNCOMPRESSED_BYTES) return fail("expands too large");
    p += 46 + bytes.readUInt16LE(p + 28) + bytes.readUInt16LE(p + 30) + bytes.readUInt16LE(p + 32);
  }
  if (total > RATIO_FLOOR_BYTES && total / Math.max(compressed, 1) > XLSX_MAX_COMPRESSION_RATIO) {
    return fail("compression ratio too high");
  }
}
