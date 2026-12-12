import { beforeAll, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import {
  parseBankCamt053,
  parseBankOfx,
  parseBankMt940,
  parseBankStatement,
} from "../../server/services/bank-statement-parser.service";
import { parseSpreadsheet } from "../../server/services/spreadsheet.service";
import { findXmlElement, iterOfxTransactions, iterXmlElements } from "../../server/utils/xml-scan";
import { assertSafeXlsxZip, UnsafeArchiveError } from "../../server/utils/zip-guard";

const TWO_MB = 2 * 1024 * 1024;
const timed = <T>(fn: () => T): [T, number] => {
  const t = Date.now();
  const r = fn();
  return [r, Date.now() - t];
};

describe("linear XML scanning matches the old regexes", () => {
  const oldFirst = (s: string, tag: string) =>
    s.match(new RegExp(`<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${tag}>`))?.[1] ??
    null;
  const oldOfx = (s: string) =>
    [...s.matchAll(/<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|(?=<\/BANKTRANLIST>))/gi)].map(
      (m) => m[1]
    );
  const frags = [
    "<Ntry>",
    "<ns:Ntry>",
    "<Ntry >",
    '<Ntry a="1">',
    "<Ntry/>",
    "<NtryX>",
    "</Ntry>",
    "</ns:Ntry>",
    "</Ntry >",
    "x",
    " ",
    "<a:b:Ntry>",
    "<",
    ">",
    "\n",
    "<Id>1</Id>",
    "<STMTTRN>",
    "</STMTTRN>",
    "</BANKTRANLIST>",
    "<stmttrn>",
    "</StmtTrn>",
    "<A>",
    "</A>",
  ];
  it("agrees on random fragment soups", () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 4000; i++) {
      let s = "";
      const n = 1 + Math.floor(rnd() * 12);
      for (let j = 0; j < n; j++) s += frags[Math.floor(rnd() * frags.length)];
      expect(findXmlElement(s, "Ntry")?.inner ?? null).toBe(oldFirst(s, "Ntry"));
      expect([...iterOfxTransactions(s)]).toEqual(oldOfx(s));
    }
  });
  it("iterates elements like matchAll", () => {
    const s = "<a:Ntry>1</a:Ntry>junk<Ntry id='x'>2</Ntry><Ntry>3";
    expect([...iterXmlElements(s, "Ntry")].map((m) => m.inner)).toEqual(["1", "2"]);
  });
});

// The old regex scanners were quadratic: 128 KB of unclosed tags took 1.2 s and each doubling took
// four times longer, so 2 MB needed about 5 minutes. The linear scanners take well under a second
// locally but 3-4x longer on a busy shared CI runner, so the caps leave room for that and still
// catch a quadratic regression by a factor of 30 or more.
const LINEAR_CAP_MS = 5_000;
const CSV_CAP_MS = 10_000;

describe("pathological parser inputs finish quickly", { timeout: 60_000 }, () => {
  it("2 MB of unclosed <Ntry> (camt053)", () => {
    const text = "<Document><BkToCstmrStmt>" + "<Ntry><Amt>1</Amt>".repeat(TWO_MB / 18);
    const [, ms] = timed(() => parseBankCamt053(text));
    expect(ms).toBeLessThan(LINEAR_CAP_MS);
  });
  it("2 MB of unclosed open tags with attributes, no '>'", () => {
    const text = "<Ntry ".repeat(TWO_MB / 6);
    const [, ms] = timed(() => parseBankCamt053(text));
    expect(ms).toBeLessThan(LINEAR_CAP_MS);
  });
  it("2 MB of OFX STMTTRN without closers / with only openers", () => {
    const [, a] = timed(() => parseBankOfx("<OFX><STMTTRN><TRNAMT>1".repeat(TWO_MB / 23)));
    const [, b] = timed(() => parseBankOfx("<STMTTRN>".repeat(TWO_MB / 9)));
    const [, c] = timed(() => parseBankOfx("<STMTTRN><MEMO>" + " ".repeat(TWO_MB)));
    expect(Math.max(a, b, c)).toBeLessThan(LINEAR_CAP_MS);
  });
  it("2 MB MT940 / CSV junk", async () => {
    const [, a] = timed(() => parseBankMt940(":61:" + "9".repeat(TWO_MB)));
    expect(a).toBeLessThan(LINEAR_CAP_MS);
    const t = Date.now();
    await parseBankStatement(Buffer.from("a,b\n" + '"x,'.repeat(TWO_MB / 3)));
    expect(Date.now() - t).toBeLessThan(CSV_CAP_MS);
  });
  it("still parses a valid camt053 entry", () => {
    const xml = `<Document><Stmt><Acct><Id><IBAN>AE07</IBAN></Id></Acct><Ntry><Amt Ccy="AED">10.50</Amt><CdtDbtInd>CRDT</CdtDbtInd><BookgDt><Dt>2026-01-02</Dt></BookgDt><NtryDtls><TxDtls><RmtInf><Ustrd>A &amp; B</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry></Stmt></Document>`;
    const r = parseBankCamt053(xml);
    expect(r.accountHint).toBe("AE07");
    expect(r.rows[0]).toMatchObject({ credit: 10.5, description: "A & B" });
  });
});

async function zipOf(files: Record<string, string | Buffer>, level = 9): Promise<Buffer> {
  const z = new JSZip();
  for (const [k, v] of Object.entries(files)) z.file(k, v);
  return z.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level },
  });
}

describe("xlsx zip-bomb guard", () => {
  // Built once: compressing 60 MB is the slow part of these tests, not the guard under test.
  let bigBomb: Buffer;
  beforeAll(async () => {
    bigBomb = await zipOf({ "xl/worksheets/sheet1.xml": Buffer.alloc(60 * 1024 * 1024, 0x61) }, 1);
  }, 60_000);
  it("accepts a normal workbook", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("S");
    ws.addRow(["Name", "Amount"]);
    ws.addRow(["a", 1]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    expect(() => assertSafeXlsxZip(buf)).not.toThrow();
    const parsed = await parseSpreadsheet(buf, "x.xlsx");
    expect(parsed.rows).toHaveLength(1);
  });
  it(
    "rejects a high-ratio / huge-expansion archive well under 2 MB",
    { timeout: 20_000 },
    async () => {
      const bomb = bigBomb;
      expect(bomb.length).toBeLessThan(TWO_MB);
      const t0 = performance.now();
      expect(() => assertSafeXlsxZip(bomb)).toThrow(UnsafeArchiveError);
      // The guard itself must stay cheap: it stops inflating at the caps.
      expect(performance.now() - t0).toBeLessThan(1_500);
      await expect(parseSpreadsheet(bomb, "x.xlsx")).rejects.toThrow(/rejected/);
      await expect(parseBankStatement(bomb, { kind: "xlsx" })).rejects.toThrow(/rejected/);
    }
  );
  it("rejects a compression ratio bomb under the total cap", { timeout: 20_000 }, async () => {
    const bomb = await zipOf({ "a.xml": Buffer.alloc(20 * 1024 * 1024, 0x61) });
    expect(() => assertSafeXlsxZip(bomb)).toThrow(/ratio/);
  });
  it("rejects too many entries", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 2500; i++) files[`f${i}.xml`] = "x";
    const buf = await zipOf(files);
    expect(() => assertSafeXlsxZip(buf)).toThrow(/entries/);
  });
  it(
    "rejects an archive whose central-directory and local-header sizes are forged",
    { timeout: 20_000 },
    async () => {
      // 40 MB of padding compresses to ~40 KB; the declared sizes are rewritten to 2000 bytes so the
      // header-only checks pass. The guard must really inflate and notice.
      const buf = await zipOf({ "sheet1.xml": Buffer.alloc(40 * 1024 * 1024, 0x20) });
      const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
      const cen = buf.readUInt32LE(eocd + 16);
      const nameLen = buf.readUInt16LE(cen + 28);
      expect(buf.readUInt32LE(cen + 24)).toBe(40 * 1024 * 1024);
      buf.writeUInt32LE(2000, cen + 24);
      const loc = buf.readUInt32LE(cen + 42);
      expect(nameLen).toBeGreaterThan(0);
      if (buf.readUInt32LE(loc + 22) !== 0) buf.writeUInt32LE(2000, loc + 22);
      expect(() => assertSafeXlsxZip(buf)).toThrow(UnsafeArchiveError);
      // a header that understates by a little (within the caps) is also refused
      const small = await zipOf({ "a.xml": "x".repeat(5000) });
      const e2 = small.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
      small.writeUInt32LE(10, small.readUInt32LE(e2 + 16) + 24);
      expect(() => assertSafeXlsxZip(small)).toThrow(/does not match/);
    }
  );
  it("guards the CT and VAT workbook importers", { timeout: 20_000 }, async () => {
    const { parseCtWorkbookRows } =
      await import("../../server/services/ct-workpaper-export.service");
    const { parseVatWorkbookRows } =
      await import("../../server/services/vat-workpaper-export.service");
    const bomb = bigBomb;
    await expect(parseCtWorkbookRows(bomb)).rejects.toThrow(/rejected/);
    await expect(parseVatWorkbookRows(bomb, "dubai")).rejects.toThrow(/rejected/);
  });
  it("rejects non-zip bytes", () => {
    expect(() =>
      assertSafeXlsxZip(Buffer.from("PK\x03\x04 not really a zip, padding padding"))
    ).toThrow(UnsafeArchiveError);
  });
});
